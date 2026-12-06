import { Request, Response } from "express";
import connectDB from "../../config/db";
import User from "../../models/user";
import { resolveMessageLocale, type MessageLocale, MESSAGE_LOCALES } from "../../i18n/locale";
import { sendEmail } from "../../utils/emailService";
import { sendHandlerError } from "../../utils/handlerErrors";
import {
  PASSWORD_RESET_RESEND_COOLDOWN_MS,
  buildPasswordResetEmail,
  buildPasswordResetUrl,
  createPasswordResetToken,
  hashPasswordResetToken,
  isWellFormedPasswordResetToken,
} from "../../utils/passwordReset";
import {
  SIGNUP_EMAIL_RE,
  hashSignupPassword,
  signupPasswordError,
} from "../../utils/signupValidation";

/** Same answer whether or not the address belongs to an account. */
export const FORGOT_PASSWORD_RESPONSE =
  "If an account exists for this email address, we've sent a link to reset the password.";
const INVALID_RESET_LINK =
  "This password reset link is invalid or has expired. Please request a new one.";

/**
 * Unknown addresses answer quickly while known ones wait for the email
 * provider; pad every answer to the same floor so the response time does not
 * tell the two apart. Tests set it to 0.
 */
export const forgotPasswordTiming = { minimumResponseMs: 700 };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function emailLocale(req: Request, accountLocale: unknown): MessageLocale {
  const fromRequest = resolveMessageLocale(req.headers["accept-language"]);
  if (fromRequest) return fromRequest;
  const account = typeof accountLocale === "string" ? accountLocale.toLowerCase() : "";
  return (MESSAGE_LOCALES as readonly string[]).includes(account) ? (account as MessageLocale) : "en";
}

async function issuePasswordReset(req: Request, email: string): Promise<void> {
  const user = await User.findOne({ email })
    .select("+passwordResetRequestedAt")
    .lean<{
      _id: unknown;
      name?: string;
      email: string;
      role?: string;
      accountStatus?: string;
      deletedAt?: Date | null;
      isAnonymized?: boolean;
      marketingLocale?: string;
      passwordResetRequestedAt?: Date;
      adminStaff?: { invitedAt?: Date; inviteAcceptedAt?: Date };
    }>();
  if (!user) return;
  if (user.deletedAt || user.isAnonymized || user.accountStatus === "suspended") return;
  // A staff admin who never accepted the invite sets the password through the invite link.
  if (user.role === "admin" && user.adminStaff?.invitedAt && !user.adminStaff.inviteAcceptedAt) return;

  const now = new Date();
  const { token, tokenHash, expiresAt } = createPasswordResetToken(now);
  // Atomic cooldown: two quick requests cannot both mail a link, and a newer
  // link replaces (invalidates) the previous one.
  const claimed = await User.findOneAndUpdate(
    {
      _id: user._id,
      $or: [
        { passwordResetRequestedAt: { $exists: false } },
        { passwordResetRequestedAt: null },
        { passwordResetRequestedAt: { $lte: new Date(now.getTime() - PASSWORD_RESET_RESEND_COOLDOWN_MS) } },
      ],
    },
    {
      $set: {
        passwordResetTokenHash: tokenHash,
        passwordResetExpires: expiresAt,
        passwordResetRequestedAt: now,
      },
    },
    { new: false, projection: { _id: 1 } },
  );
  if (!claimed) return;

  const { subject, html } = buildPasswordResetEmail({
    name: user.name || "",
    resetUrl: buildPasswordResetUrl(token),
    locale: emailLocale(req, user.marketingLocale),
  });
  const sent = await sendEmail(user.email, subject, html, {
    template: "password_reset",
    relatedUser: String(user._id),
    // The link is a credential: keep it out of logs.
    redactLogUrls: true,
  });
  if (!sent) {
    // Let the user retry at once instead of waiting for the cooldown.
    await User.updateOne(
      { _id: user._id, passwordResetTokenHash: tokenHash },
      { $unset: { passwordResetTokenHash: "", passwordResetExpires: "", passwordResetRequestedAt: "" } },
    );
  }
}

export const forgotPassword = async (req: Request, res: Response) => {
  const startedAt = Date.now();
  try {
    const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!rawEmail || rawEmail.length > 254 || !SIGNUP_EMAIL_RE.test(rawEmail)) {
      return res.status(400).json({ success: false, msg: "Please provide a valid email address" });
    }
    await connectDB();
    try {
      await issuePasswordReset(req, rawEmail);
    } catch (error) {
      // Never surface account-specific failures: the answer stays generic.
      console.error("Password reset request failed:", (error as Error)?.message || error);
    }
    const remaining = forgotPasswordTiming.minimumResponseMs - (Date.now() - startedAt);
    if (remaining > 0) await wait(remaining);
    return res.status(200).json({ success: true, msg: FORGOT_PASSWORD_RESPONSE });
  } catch (error) {
    return sendHandlerError(res, error, "We couldn't process your request. Please try again.");
  }
};

export const resetPassword = async (req: Request, res: Response) => {
  try {
    const token = req.body?.token;
    const newPassword = req.body?.newPassword ?? req.body?.password;
    if (!isWellFormedPasswordResetToken(token)) {
      return res.status(400).json({ success: false, msg: INVALID_RESET_LINK, code: "INVALID_RESET_TOKEN" });
    }
    if (typeof newPassword !== "string" || !newPassword) {
      return res.status(400).json({ success: false, msg: "Please provide a new password" });
    }
    const passwordError = signupPasswordError(newPassword);
    if (passwordError) {
      return res.status(400).json({ success: false, msg: passwordError });
    }

    await connectDB();
    const now = new Date();
    const hashedPassword = await hashSignupPassword(newPassword);
    // One atomic update consumes the token: a second use, an expired token or
    // a token replaced by a newer request matches nothing.
    const user = await User.findOneAndUpdate(
      {
        passwordResetTokenHash: hashPasswordResetToken(token),
        passwordResetExpires: { $gt: now },
        deletedAt: null,
        isAnonymized: { $ne: true },
      },
      {
        $set: { password: hashedPassword, passwordChangedAt: now },
        $unset: { passwordResetTokenHash: "", passwordResetExpires: "", passwordResetRequestedAt: "" },
      },
      { new: true, projection: { _id: 1 } },
    );
    if (!user) {
      return res.status(400).json({ success: false, msg: INVALID_RESET_LINK, code: "INVALID_RESET_TOKEN" });
    }

    // Older sessions are revoked by passwordChangedAt; drop this browser's too.
    const isProduction = process.env.NODE_ENV === "production";
    res.clearCookie("auth-token", {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? "none" : "lax",
      path: "/",
    });
    return res.status(200).json({
      success: true,
      msg: "Your password has been reset. You can now log in with your new password.",
    });
  } catch (error) {
    return sendHandlerError(res, error, "We couldn't reset your password. Please try again.");
  }
};
