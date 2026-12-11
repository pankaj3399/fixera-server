import { InvoiceSettlementBasisSchema, RefundCreditFactSchema, type InvoiceSettlementBasis, type RefundCreditFact } from "./invoiceSettlement";
import { Schema, model, Document, Types } from "mongoose";
import { STRIPE_CONFIG } from "../services/stripe";
import { VatBreakdownLine } from "../Types/stripe";
import { PEPPOL_DISPATCH_STATUSES, type PeppolDispatchStatus } from "../constants/peppol";
import type { TransferStatus } from "../utils/paymentSafety";
import type { InvoiceArtifactHistoryEntry } from "../Types/invoice";

type PaymentPeppolStatus = PeppolDispatchStatus;

export interface ManualArtifactClaim {
  key: string;
  side: "customer" | "supplier";
  documentType: "invoice" | "credit_note";
  invoiceNumber?: string;
  createdAt: Date;
}

export type PaymentStatus =
  | "pending"
  | "authorized"
  | "completed"
  | "failed"
  | "refunded"
  | "partially_refunded"
  | "disputed";

export type { TransferStatus } from "../utils/paymentSafety";

export interface IPaymentRefund {
  amount: number;
  reason?: string;
  refundId?: string;
  operationKey?: string;
  refundedAt: Date;
  source: "professional" | "platform" | "mixed";
  notes?: string;
  /** Actual actor for an API/admin-initiated refund; absent for provider webhooks. */
  refundedBy?: Types.ObjectId;
  /** Only populated when the authoritative record stores the split. */
  netAmount?: number;
  vatAmount?: number;
  vatRate?: number;
  /** Extra-cost refunds are not part of the base payment refundable total. */
  kind?: "booking" | "extra_cost";
  /** Logical completion-refund obligation this extra-cost row belongs to. */
  obligationId?: string;
  /**
   * Actual provider refund status when it was recorded. Missing on legacy rows
   * (treated as an actual/succeeded refund); failed/canceled rows do not
   * consume refundable capacity or appear as money returned.
   */
  status?: "pending" | "requires_action" | "succeeded" | "failed" | "canceled";
}

export interface PaymentDiscountSnapshot {
  loyaltyTier?: string;
  loyaltyPercentage?: number;
  loyaltyAmount?: number;
  repeatBuyerPercentage?: number;
  repeatBuyerAmount?: number;
  pointsRedeemed?: number;
  pointsDiscountAmount?: number;
  referralDiscountAmount?: number;
  codeDiscountAmount?: number;
  codeLabel?: string;
  totalDiscount?: number;
  originalAmount?: number;
}

export interface IPayment extends Document {
  booking: Types.ObjectId;
  bookingNumber?: string;
  milestoneIndex?: number;
  milestoneTitle?: string;
  customer: Types.ObjectId;
  professional?: Types.ObjectId;
  status: PaymentStatus;
  method?: "card" | "bank_transfer" | "cash";

  currency: string;
  amount: number;
  netAmount?: number;
  vatAmount?: number;
  vatRate?: number;
  totalWithVat?: number;
  reverseCharge?: boolean;
  vatBreakdown?: VatBreakdownLine[];
  /** F1 round 5: the discount this charge's checkout gave (the ledger source once `booking.payment` moves on). */
  discount?: PaymentDiscountSnapshot;
  platformCommission?: number;
  professionalPayout?: number;
  /** QA1 N4: the professional's net price after a partial refund (what the transfer pays, before VAT). */
  professionalPayoutAfterRefund?: number;
  extraCostAmount?: number;
  extraCostCustomerNetAmount?: number;
  extraCostVatAmount?: number;
  extraCostPlatformFee?: number;
  extraCostNetAmount?: number;
  extraCostCustomerDiscount?: number;
  extraCostLoyaltyTier?: string;
  extraCostLoyaltyPercentage?: number;
  extraCostPlatformCommission?: number;
  /** Platform commission % applied when the extra-cost charge was created. */
  extraCostCommissionPercent?: number;
  extraCostProfessionalPayout?: number;
  extraCostStatus?: "pending" | "succeeded" | "failed" | "refunded";
  extraCostPaymentSucceeded?: boolean;
  extraCostPaidAt?: Date;
  extraCostStripePaymentIntentId?: string;
  extraCostStripeChargeId?: string;
  extraCostTransferId?: string;
  extraCostTransferStatus?: "pending" | "succeeded" | "failed";
  extraCostTransferFailureReason?: string;
  extraCostTransferAttemptedAt?: Date;

  stripePaymentIntentId?: string;
  stripeChargeId?: string;
  stripeTransferId?: string;
  stripeDestinationPayment?: string;
  transferStatus?: TransferStatus;
  transferIdempotencyKey?: string;
  transferAttempt?: number;
  transferFailureReason?: string;
  /** Round 6 A: platform-funded part of the payout (its own transfer, minor units). */
  balanceTopUpTransferId?: string;
  balanceTopUpAmount?: number;
  transferAttemptedAt?: Date;
  /** Amount of stripeTransferId in minor units of transferCurrency (19D round 5). */
  transferAmount?: number;
  transferCurrency?: string;

  refunds: IPaymentRefund[];

  authorizedAt?: Date;
  capturedAt?: Date;
  transferredAt?: Date;
  refundedAt?: Date;
  canceledAt?: Date;
  failedAt?: Date;

  invoiceNumber?: string;
  invoiceUrl?: string;
  invoiceUblUrl?: string;
  invoiceGeneratedAt?: Date;
  peppolDispatchStatus?: PaymentPeppolStatus;
  peppolDispatchReason?: string;
  peppolDispatchReference?: string;
  peppolDispatchedAt?: Date;
  supplierPeppolDispatchStatus?: PaymentPeppolStatus;
  supplierPeppolDispatchReason?: string;
  supplierPeppolDispatchReference?: string;
  supplierPeppolDispatchedAt?: Date;
  supplierInvoiceNumber?: string;
  supplierInvoiceUrl?: string;
  supplierInvoiceUblUrl?: string;
  supplierInvoiceGeneratedAt?: Date;
  creditNoteNumber?: string;
  creditNoteUrl?: string;
  creditNoteUblUrl?: string;
  creditNoteGeneratedAt?: Date;
  creditNoteRelatedInvoiceNumber?: string;
  creditNotePeppolDispatchStatus?: PaymentPeppolStatus;
  creditNotePeppolDispatchReason?: string;
  creditNotePeppolDispatchReference?: string;
  creditNoteGenerationClaim?: string;
  supplierCreditNoteNumber?: string;
  supplierCreditNoteUrl?: string;
  supplierCreditNoteUblUrl?: string;
  supplierCreditNoteGeneratedAt?: Date;
  supplierCreditNoteRelatedInvoiceNumber?: string;
  supplierCreditNotePeppolDispatchStatus?: PaymentPeppolStatus;
  supplierCreditNotePeppolDispatchReason?: string;
  supplierCreditNotePeppolDispatchReference?: string;

  invoiceArtifactHistory?: InvoiceArtifactHistoryEntry[];
  invoiceSettlementBasis?: InvoiceSettlementBasis;
  refundCreditLedger?: RefundCreditFact[];

  manualArtifactClaims?: ManualArtifactClaim[];

  metadata?: Record<string, any>;

  createdAt: Date;
  updatedAt: Date;
}

const PaymentRefundSchema = new Schema<IPaymentRefund>(
  {
    amount: { type: Number, required: true },
    reason: { type: String, maxlength: 500 },
    refundId: { type: String },
    operationKey: { type: String, maxlength: 200 },
    refundedAt: { type: Date, default: Date.now },
    source: {
      type: String,
      enum: ["professional", "platform", "mixed"],
      default: "platform",
      required: true,
    },
    notes: { type: String, maxlength: 1000 },
    refundedBy: { type: Schema.Types.ObjectId, ref: "User" },
    netAmount: { type: Number, min: 0 },
    vatAmount: { type: Number, min: 0 },
    vatRate: { type: Number, min: 0, max: 100 },
    kind: { type: String, enum: ["booking", "extra_cost"], default: "booking" },
    obligationId: { type: String, maxlength: 100 },
    status: {
      type: String,
      enum: ["pending", "requires_action", "succeeded", "failed", "canceled"],
    },
  },
  { _id: false }
);

const InvoiceArtifactHistorySchema = new Schema<InvoiceArtifactHistoryEntry>(
  {
    side: { type: String, enum: ["customer", "supplier"], required: true },
    documentType: { type: String, enum: ["invoice", "credit_note"], required: true },
    invoiceNumber: { type: String, required: true },
    invoiceUrl: { type: String },
    invoiceUblUrl: { type: String },
    generatedAt: { type: Date },
    relatedInvoiceNumber: { type: String },
    replacedAt: { type: Date, required: true },
  },
  { _id: false },
);

const ManualArtifactClaimSchema = new Schema<ManualArtifactClaim>(
  {
    key: { type: String, required: true },
    side: { type: String, enum: ["customer", "supplier"], required: true },
    documentType: { type: String, enum: ["invoice", "credit_note"], required: true },
    invoiceNumber: { type: String },
    createdAt: { type: Date, required: true },
  },
  { _id: false },
);

const SUPPORTED_CURRENCIES = STRIPE_CONFIG.supportedCurrencies.length
  ? STRIPE_CONFIG.supportedCurrencies
  : [STRIPE_CONFIG.defaultCurrency || "EUR"];
const DEFAULT_CURRENCY = SUPPORTED_CURRENCIES.includes(STRIPE_CONFIG.defaultCurrency)
  ? STRIPE_CONFIG.defaultCurrency
  : SUPPORTED_CURRENCIES[0];

const PaymentSchema = new Schema<IPayment>(
  {
    booking: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    bookingNumber: { type: String },
    milestoneIndex: { type: Number },
    milestoneTitle: { type: String, maxlength: 200 },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    professional: { type: Schema.Types.ObjectId, ref: "User" },
    status: {
      type: String,
      enum: ["pending", "authorized", "completed", "failed", "refunded", "partially_refunded", "disputed"],
      default: "pending",
      required: true,
    },
    method: {
      type: String,
      enum: ["card", "bank_transfer", "cash"],
    },

    currency: { type: String, enum: SUPPORTED_CURRENCIES, default: DEFAULT_CURRENCY },
    amount: { type: Number, required: true },
    netAmount: { type: Number },
    vatAmount: { type: Number },
    vatRate: { type: Number },
    totalWithVat: { type: Number },
    reverseCharge: { type: Boolean },
    vatBreakdown: [{
      description: { type: String, required: true },
      netAmount: { type: Number, required: true },
      vatRate: { type: Number, required: true },
      vatAmount: { type: Number, required: true },
      totalAmount: { type: Number, required: true },
      vatCountry: { type: String },
      vatLabel: { type: String },
    }],
    discount: {
      type: new Schema({
        loyaltyTier: { type: String },
        loyaltyPercentage: { type: Number },
        loyaltyAmount: { type: Number },
        repeatBuyerPercentage: { type: Number },
        repeatBuyerAmount: { type: Number },
        pointsRedeemed: { type: Number },
        pointsDiscountAmount: { type: Number },
        referralDiscountAmount: { type: Number },
        codeDiscountAmount: { type: Number },
        codeLabel: { type: String },
        totalDiscount: { type: Number },
        originalAmount: { type: Number },
      }, { _id: false }),
      default: undefined,
    },
    platformCommission: { type: Number },
    professionalPayout: { type: Number },
    professionalPayoutAfterRefund: { type: Number, min: 0 },
    extraCostAmount: { type: Number },
    extraCostCustomerNetAmount: { type: Number },
    extraCostVatAmount: { type: Number },
    extraCostPlatformFee: { type: Number },
    extraCostNetAmount: { type: Number },
    extraCostCustomerDiscount: { type: Number },
    extraCostLoyaltyTier: { type: String },
    extraCostLoyaltyPercentage: { type: Number },
    extraCostPlatformCommission: { type: Number },
    extraCostCommissionPercent: { type: Number, min: 0 },
    extraCostProfessionalPayout: { type: Number },
    extraCostStatus: { type: String, enum: ["pending", "succeeded", "failed", "refunded"] },
    extraCostPaymentSucceeded: { type: Boolean },
    extraCostPaidAt: { type: Date },
    extraCostStripePaymentIntentId: { type: String },
    extraCostStripeChargeId: { type: String },
    extraCostTransferId: { type: String },
    extraCostTransferStatus: { type: String, enum: ["pending", "succeeded", "failed"] },
    extraCostTransferFailureReason: { type: String, maxlength: 1000 },
    extraCostTransferAttemptedAt: { type: Date },

    stripePaymentIntentId: { type: String },
    stripeChargeId: { type: String },
    stripeTransferId: { type: String },
    stripeDestinationPayment: { type: String },
    transferStatus: { type: String, enum: ["pending", "succeeded", "failed"] },
    transferIdempotencyKey: { type: String },
    transferAttempt: { type: Number, min: 0, default: 0 },
    transferFailureReason: { type: String, maxlength: 1000 },
    balanceTopUpTransferId: { type: String },
    balanceTopUpAmount: { type: Number, min: 0 },
    transferAttemptedAt: { type: Date },
    // 19D round 5: the milestone and booking payout writers always set these,
    // but without schema paths Mongoose (strict) dropped them, so every
    // payment record showed "Transfer amount: Not recorded".
    transferAmount: { type: Number, min: 0 },
    transferCurrency: { type: String },

    refunds: { type: [PaymentRefundSchema], default: [] },

    authorizedAt: { type: Date },
    capturedAt: { type: Date },
    transferredAt: { type: Date },
    refundedAt: { type: Date },
    canceledAt: { type: Date },
    failedAt: { type: Date },

    invoiceNumber: { type: String },
    invoiceUrl: { type: String },
    invoiceUblUrl: { type: String },
    invoiceGeneratedAt: { type: Date },
    peppolDispatchStatus: { type: String, enum: PEPPOL_DISPATCH_STATUSES },
    peppolDispatchReason: { type: String },
    peppolDispatchReference: { type: String },
    peppolDispatchedAt: { type: Date },
    supplierPeppolDispatchStatus: { type: String, enum: PEPPOL_DISPATCH_STATUSES },
    supplierPeppolDispatchReason: { type: String },
    supplierPeppolDispatchReference: { type: String },
    supplierPeppolDispatchedAt: { type: Date },
    supplierInvoiceNumber: { type: String },
    supplierInvoiceUrl: { type: String },
    supplierInvoiceUblUrl: { type: String },
    supplierInvoiceGeneratedAt: { type: Date },
    creditNoteNumber: { type: String },
    creditNoteUrl: { type: String },
    creditNoteUblUrl: { type: String },
    creditNoteGeneratedAt: { type: Date },
    creditNoteRelatedInvoiceNumber: { type: String },
    creditNotePeppolDispatchStatus: { type: String, enum: PEPPOL_DISPATCH_STATUSES },
    creditNotePeppolDispatchReason: { type: String },
    creditNotePeppolDispatchReference: { type: String },
    creditNoteGenerationClaim: { type: String },
    supplierCreditNoteNumber: { type: String },
    supplierCreditNoteUrl: { type: String },
    supplierCreditNoteUblUrl: { type: String },
    supplierCreditNoteGeneratedAt: { type: Date },
    supplierCreditNoteRelatedInvoiceNumber: { type: String },
    supplierCreditNotePeppolDispatchStatus: { type: String, enum: PEPPOL_DISPATCH_STATUSES },
    supplierCreditNotePeppolDispatchReason: { type: String },
    supplierCreditNotePeppolDispatchReference: { type: String },
    invoiceArtifactHistory: { type: [InvoiceArtifactHistorySchema], default: [] },
    invoiceSettlementBasis: { type: InvoiceSettlementBasisSchema, select: false },
    refundCreditLedger: { type: [RefundCreditFactSchema], default: undefined, select: false },
    manualArtifactClaims: { type: [ManualArtifactClaimSchema], default: [] },

    metadata: { type: Schema.Types.Mixed },
  },
  {
    timestamps: true,
  }
);

PaymentSchema.index({ booking: 1, milestoneIndex: 1 }, { unique: true, sparse: true });
// Ensure only one non-milestone payment per booking
PaymentSchema.index(
  { booking: 1 },
  { unique: true, partialFilterExpression: { milestoneIndex: null } }
);
PaymentSchema.index({ status: 1 });
PaymentSchema.index({ customer: 1, status: 1 });
PaymentSchema.index({ professional: 1, status: 1 });
PaymentSchema.index({ bookingNumber: 1 });
// Ignore legacy null/missing values while enforcing uniqueness for real Stripe IDs.
PaymentSchema.index(
  { stripePaymentIntentId: 1 },
  { unique: true, partialFilterExpression: { stripePaymentIntentId: { $type: 'string' } } },
);

const Payment = model<IPayment>("Payment", PaymentSchema);

export default Payment;
