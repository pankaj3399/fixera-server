import crypto from "crypto";
import { escapeHtml } from "./emailService";
import { getFrontendUrl } from "./frontendUrl";
import type { MessageLocale } from "../i18n/locale";

/** A reset link is valid for one hour and for a single use. */
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

/** A second request for the same account within this window sends no new email. */
export const PASSWORD_RESET_RESEND_COOLDOWN_MS = 60 * 1000;

/** 32 random bytes as hex: the only form of the raw token the API accepts. */
const PASSWORD_RESET_TOKEN_RE = /^[a-f0-9]{64}$/;

export function createPasswordResetToken(now: Date = new Date()): {
  token: string;
  tokenHash: string;
  expiresAt: Date;
} {
  const token = crypto.randomBytes(32).toString("hex");
  return {
    token,
    tokenHash: hashPasswordResetToken(token),
    expiresAt: new Date(now.getTime() + PASSWORD_RESET_TTL_MS),
  };
}

/** Only this SHA-256 hash is stored; the raw token lives in the email only. */
export function hashPasswordResetToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function isWellFormedPasswordResetToken(value: unknown): value is string {
  return typeof value === "string" && PASSWORD_RESET_TOKEN_RE.test(value);
}

export function buildPasswordResetUrl(token: string): string {
  return `${getFrontendUrl()}/reset-password?token=${encodeURIComponent(token)}`;
}

/**
 * A session issued against an earlier password is no longer accepted, so a
 * reset signs out every other session. Sessions carry `pwv`, the
 * passwordChangedAt (ms, 0 = never reset) their login read together with the
 * password hash it checked: any other value means the password changed after
 * that check began (a reset in the same second, or one committed while the
 * login was comparing the old password), and the session is revoked.
 * Tokens issued before `pwv` existed fall back to their second-precision
 * `iat`; one issued in the reset's second is revoked as well (every new login
 * carries `pwv`, so this no longer rejects a legitimate login).
 */
export function isSessionRevokedByPasswordChange(
  decoded: { iat?: number; pwv?: unknown } | null | undefined,
  user: { passwordChangedAt?: Date | string | null } | null | undefined,
): boolean {
  const changedAt = user?.passwordChangedAt ? new Date(user.passwordChangedAt).getTime() : NaN;
  if (!Number.isFinite(changedAt)) return false;
  const version = decoded?.pwv;
  if (typeof version === "number" && Number.isFinite(version)) return version !== changedAt;
  const issuedAt = decoded?.iat;
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt)) return true;
  return issuedAt <= Math.floor(changedAt / 1000);
}

type ResetEmailCopy = {
  subject: string;
  title: string;
  greeting: (name: string) => string;
  intro: string;
  button: string;
  expiry: string;
  ignore: string;
  fallback: string;
};

const RESET_EMAIL_COPY: Record<MessageLocale, ResetEmailCopy> = {
  en: {
    subject: "Reset your Fixtract password",
    title: "Password reset",
    greeting: (name) => `Hello ${name},`,
    intro: "We received a request to reset the password of your Fixtract account. Click the button below to choose a new password.",
    button: "Reset password",
    expiry: "This link expires in 1 hour and can be used only once.",
    ignore: "If you did not ask for this, you can ignore this email: your password stays unchanged.",
    fallback: "If the button does not work, copy this link into your browser:",
  },
  nl: {
    subject: "Stel je Fixtract-wachtwoord opnieuw in",
    title: "Wachtwoord opnieuw instellen",
    greeting: (name) => `Hallo ${name},`,
    intro: "We hebben een verzoek ontvangen om het wachtwoord van je Fixtract-account opnieuw in te stellen. Klik op de knop hieronder om een nieuw wachtwoord te kiezen.",
    button: "Wachtwoord opnieuw instellen",
    expiry: "Deze link verloopt over 1 uur en kan maar één keer gebruikt worden.",
    ignore: "Heb je dit niet gevraagd? Dan kun je deze e-mail negeren: je wachtwoord blijft ongewijzigd.",
    fallback: "Werkt de knop niet? Kopieer dan deze link in je browser:",
  },
  fr: {
    subject: "Réinitialisez votre mot de passe Fixtract",
    title: "Réinitialisation du mot de passe",
    greeting: (name) => `Bonjour ${name},`,
    intro: "Nous avons reçu une demande de réinitialisation du mot de passe de votre compte Fixtract. Cliquez sur le bouton ci-dessous pour choisir un nouveau mot de passe.",
    button: "Réinitialiser le mot de passe",
    expiry: "Ce lien expire dans 1 heure et ne peut être utilisé qu'une seule fois.",
    ignore: "Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail : votre mot de passe reste inchangé.",
    fallback: "Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :",
  },
};

export function buildPasswordResetEmail(params: {
  name: string;
  resetUrl: string;
  locale: MessageLocale;
}): { subject: string; html: string } {
  const copy = RESET_EMAIL_COPY[params.locale] || RESET_EMAIL_COPY.en;
  // Attribute escaping only (no "/" entities): the email log redactor must
  // still recognise the URL to strip the token from development logs.
  const safeUrl = params.resetUrl
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
      <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; border-radius: 10px 10px 0 0; text-align: center;">
        <h1 style="color: white; margin: 0; font-size: 28px;">Fixtract</h1>
        <p style="color: white; margin: 10px 0 0 0; font-size: 16px;">${escapeHtml(copy.title)}</p>
      </div>
      <div style="background: #f8f9fa; padding: 30px; border-radius: 0 0 10px 10px;">
        <h2 style="color: #333; margin: 0 0 20px 0;">${escapeHtml(copy.greeting(params.name || ""))}</h2>
        <p style="color: #666; line-height: 1.6; margin-bottom: 25px;">${escapeHtml(copy.intro)}</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${safeUrl}" style="background: #667eea; color: white; padding: 14px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">${escapeHtml(copy.button)}</a>
        </div>
        <p style="color: #666; line-height: 1.6;">${escapeHtml(copy.expiry)}</p>
        <p style="color: #666; line-height: 1.6;">${escapeHtml(copy.ignore)}</p>
        <p style="color: #999; font-size: 12px; line-height: 1.6; word-break: break-all;">${escapeHtml(copy.fallback)}<br />${safeUrl}</p>
      </div>
    </div>
  `;
  return { subject: copy.subject, html };
}
