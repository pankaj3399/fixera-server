import { InvoiceSettlementBasisSchema, RefundCreditFactSchema, type InvoiceSettlementBasis, type RefundCreditFact } from "./invoiceSettlement";
import { archiveStatusEntries, pushedStatusEntries, stampEntryActors } from '../utils/bookingEvents/archive';
import mongoose, { Schema, model, Document, Types } from "mongoose";
import { getNextSequence } from "../utils/counterSequence";
import { STRIPE_CONFIG } from "../services/stripe";
import { VatBreakdownLine } from "../Types/stripe";
import { PEPPOL_DISPATCH_STATUSES, type PeppolDispatchStatus } from "../constants/peppol";
import type { InvoiceArtifactHistoryEntry } from "../Types/invoice";
import { releaseCalendarReservations } from "../utils/support/calendarReservations";

const SUPPORTED_CURRENCIES = STRIPE_CONFIG.supportedCurrencies.length
  ? STRIPE_CONFIG.supportedCurrencies
  : [STRIPE_CONFIG.defaultCurrency || "EUR"];

export type BookingStatus =
  | 'rfq'           // Request for Quote - Initial state when customer requests
  | 'rfq_accepted'  // Professional accepted the RFQ, working on quotation
  | 'draft_quote'   // Professional-initiated quotation (entry 1.2), no RFQ step
  | 'quoted'        // Professional has provided a quote
  | 'quote_accepted'// Customer accepted the quote
  | 'quote_rejected'// Customer rejected the quote
  | 'payment_pending' // Payment is being processed
  | 'booked'        // Payment successful, booking confirmed
  | 'rescheduling_requested' // Professional proposed a new schedule, awaiting customer response
  | 'in_progress'   // Work has started
  | 'professional_completed' // Professional confirmed completion, awaiting customer confirmation
  | 'completed'     // Work finished and confirmed by customer
  | 'cancelled'     // Booking cancelled by either party
  | 'dispute'       // Issue raised
  | 'refunded';     // Payment refunded

export type ExtraCostType = 'unit_adjustment' | 'condition' | 'option' | 'other';
export type ExtraCostStatus = 'pending' | 'confirmed' | 'disputed';

export type BookingType = 'professional' | 'project';

export interface IRFQAnswer {
  questionId?: string;
  question: string;
  answer: string;
  fieldType?: 'text' | 'number' | 'date' | 'dropdown' | 'checkbox' | 'file';
}

export interface IQuote {
  amount: number;
  currency: string;
  description?: string;
  breakdown?: {
    item: string;
    quantity?: number;
    unitPrice?: number;
    totalPrice: number;
  }[];
  validUntil?: Date;
  termsAndConditions?: string;
  estimatedDuration?: string; // e.g., "2 weeks", "3 days"
  submittedAt: Date;
  submittedBy: Types.ObjectId; // Professional who submitted the quote
}

export interface IQuotationMilestone {
  title: string;
  amount: number;
  description?: string;
  dueCondition: 'on_start' | 'on_milestone_start' | 'on_milestone_completion' | 'custom_date';
  customDueDate?: Date;
  order: number;
  status: 'pending' | 'invoiced' | 'paid' | 'overdue';
}

export type IntakeStatus = 'requested' | 'accepted' | 'cancelled';

export interface IIntakeRescheduleRequest {
  status: 'pending' | 'accepted' | 'declined';
  requestedBy: Types.ObjectId;
  requestedByRole: 'customer' | 'professional';
  requestedAt: Date;
  reason?: string;
  startDate: Date;
  endDate: Date;
  bufferEndDate?: Date;
  respondedAt?: Date;
  respondedBy?: Types.ObjectId;
}

export interface IBookingMilestone extends IQuotationMilestone {
  workStatus?: 'pending' | 'in_progress' | 'completed';
  stripePaymentIntentId?: string;
  /**
   * The PaymentIntent that actually settled this milestone. Written only by
   * the payment-success paths (unlike `stripePaymentIntentId`, which the
   * checkout also sets), so it is a settlement fact; absent on milestones
   * paid before it existed.
   */
  paidStripePaymentIntentId?: string;
  payoutTransferId?: string;
  payoutTransferAmount?: number;
  payoutTransferCurrency?: string;
  payoutGross?: number;
  payoutVat?: number;
  payoutTransferredAt?: Date;
  /**
   * Retry identity of the milestone payout transfer: part of its Stripe
   * idempotency key, bumped only once an attempt is definitively rejected or
   * its transfer was reversed.
   */
  payoutAttempt?: number;
  /** The attempt sent to Stripe and not reconciled yet: retries resend exactly this. */
  payoutPendingAmount?: number;
  payoutPendingCurrency?: string;
  payoutPendingGross?: number;
  payoutPendingVat?: number;
  /** Connected account the pending attempt was sent to (a retry must not change it). */
  payoutPendingDestination?: string;
  /** Settled amount (minor units) of the milestone's charge for the pending attempt. */
  payoutPendingSettled?: number;
  /** Set when Stripe reversed (or failed) payoutTransferId; the payout is due again. */
  payoutReversedAt?: Date;
  payoutReversedTransferIds?: string[];
  /**
   * Round 6 F: cash refunded on this milestone's own charge by a refund
   * request (its professional share incl. VAT), the net part of it, and the
   * request operations already applied (a retry never refunds twice).
   */
  refundedAmount?: number;
  refundedNetAmount?: number;
  /** Round 6 A: the platform-funded part of this milestone's payout (minor units). */
  payoutTopUpTransferId?: string;
  payoutTopUpAmount?: number;
  payoutTopUpCurrency?: string;
  /**
   * Round 7 A: minor units of the payout (and of its top-up) reversed by
   * refunds of this milestone after it was paid out, and the refund
   * operations already reversed.
   */
  payoutTransferReversedAmount?: number;
  payoutTopUpReversedAmount?: number;
  payoutReversalKeys?: string[];
  /**
   * Refunds whose payout reversal Stripe refused (e.g. the professional's
   * balance was already paid out): the customer was refunded, the part named
   * here (minor units) stayed with the professional. Shown in the admin
   * payment oversight; cleared when a retry of that refund reverses it.
   */
  payoutReversalFailures?: Array<{ operationKey: string; amount: number; currency?: string; reason?: string; failedAt: Date }>;
  refundOperationKeys?: string[];
  stripeClientSecret?: string;
  startedAt?: Date;
  completedAt?: Date;
  paidAt?: Date;
}

/**
 * Immutable discount snapshot of one captured payment (a milestone or the
 * whole booking). Written once per PaymentIntent when the payment succeeds,
 * so a later milestone checkout that replaces `booking.payment` cannot erase
 * it. Amounts are copied from that payment's own checkout snapshot; zero is a
 * recorded zero, never a guess.
 */
export interface IPaymentDiscountLedgerEntry {
  netAmount?: number;
  vatAmount?: number;
  totalWithVat?: number;
  platformCommission?: number;
  professionalPayout?: number;
  vatRate?: number;
  reverseCharge?: boolean;

  paymentIntentId: string;
  milestoneIndex?: number;
  currency?: string;
  originalAmount: number;
  loyaltyAmount: number;
  repeatBuyerAmount: number;
  pointsDiscountAmount: number;
  codeDiscountAmount: number;
  referralDiscountAmount?: number;
  totalDiscount: number;
  recordedAt: Date;
}

export interface IQuoteMaterial {
  name: string;
  quantity?: number;
  unit?: string;
  description?: string;
}

export interface IQuoteCustomerTotals {
  commissionPercent: number;
  professionalNetAmount: number;
  /** Customer net after recorded quote-time automatic discounts, before VAT. */
  customerNetAmount: number;
  /** Alias kept for the frontend contract. */
  amountBeforeDiscounts?: number;
  vatAmount?: number;
  vatBreakdown?: VatBreakdownLine[];
  vatRate?: number;
  totalWithVat?: number;
  /** Alias kept for the frontend contract. */
  totalAmount?: number;
  currency: string;
  recordedAt: Date;
  discount?: Record<string, unknown>;
}

export interface IQuoteVersion {
  version: number;
  quotationNumber: string;
  scope: string;
  warrantyDuration: { value: number; unit: 'months' | 'years' };
  materialsIncluded: boolean;
  materials?: IQuoteMaterial[];
  description: string;
  pricingLines?: IQuotationPricingLine[];
  totalAmount: number;
  currency: string;
  milestones?: IQuotationMilestone[];
  /** Absent on quotes with an execution start date (offline renovation planning). */
  preparationDuration?: { value: number; unit: 'hours' | 'days' };
  /** Offline renovation planning: execution start day (YYYY-MM-DD, professional's zone) set by the professional. */
  executionStartDate?: string;
  executionDuration: { value: number; unit: 'hours' | 'days' };
  bufferDuration?: { value: number; unit: 'hours' | 'days' };
  validUntil: Date;
  createdAt: Date;
  changeNote?: string;
  /** Recorded at the submit/edit mutation; null/absent for legacy versions. */
  createdBy?: Types.ObjectId;
  /** Rejection provenance bound to this exact version. */
  rejectedAt?: Date;
  rejectionReason?: string;
  rejectedBy?: Types.ObjectId;
  /** Customer-facing amounts frozen at submit/edit; absent for legacy versions. */
  customerTotals?: IQuoteCustomerTotals;
  /** Earliest feasible execution start computed server-side at submit/edit; null when unavailable. */
  firstPossibleStart?: Date | null;
  /** VAT parameters resolved at submit/edit (FT3-18b); absent for older versions. */
  vatDetermination?: {
    customerType?: 'B2B' | 'B2C';
    article47Class?: string | null;
    vatAddressType?: string;
    vatCountry?: string;
    reverseCharge?: boolean;
  };
  /** Service address as submitted with this version; absent for legacy versions. */
  serviceLocation?: {
    country?: string;
    address?: string;
    city?: string;
    postalCode?: string;
    coordinates?: [number, number];
  };
}

export interface IBookingSnapshotQuestion {
  questionId?: string;
  question: string;
  type?: string;
  options?: string[];
  isRequired?: boolean;
  professionalAttachments?: string[];
}

export interface IBookingSnapshot {
  capturedAt: Date;
  source: 'booking_creation' | 'schedule_selection' | 'direct_quotation_creation';
  project?: {
    id: string;
    title: string;
    category?: string;
    service?: string;
    areaOfWork?: string;
    description?: string;
    priceModel?: string;
    timeMode?: string;
    media?: { images?: string[]; video?: string };
    termsConditions?: Array<{
      name: string;
      description: string;
      type?: 'condition' | 'warning';
      additionalCost?: number;
      isCustom?: boolean;
    }>;
    customConfirmationMessage?: string;
    minResources?: number;
    minOverlapPercentage?: number;
    resourcesCount?: number;
  };
  questions?: {
    rfq?: IBookingSnapshotQuestion[];
    postBooking?: IBookingSnapshotQuestion[];
    vat?: Array<{ fieldName: string; question?: string; type?: string }>;
  };
  schedule?: Record<string, unknown>;
  location?: Record<string, unknown>;
  selectedSubprojectIndex?: number;
  selectedSubproject?: Record<string, unknown>;
  selectedExtraOptions?: Array<Record<string, unknown>>;
  checkoutSnapshot?: Record<string, unknown>;
  scheduleSnapshot?: { quantity?: number; executionDuration?: { value: number; unit: 'hours' | 'days' }; preparationDuration?: { value: number; unit: 'hours' | 'days' }; bufferDuration?: { value: number; unit: 'hours' | 'days' }; version?: number };
  parties?: Record<string, unknown>;
  serviceConfigurationId?: string;
}

export interface IQuotationPricingLine {
  description: string;
  price: number;
  vatRate: number;
  vatCountry?: string;
  vatLabel?: string;
}

export interface IExtraCost {
  type: ExtraCostType;
  name: string;
  justification: string;
  amount: number;
  referenceIndex?: number;
  estimatedUnits?: number;
  actualUnits?: number;
  unitPrice?: number;
}

export interface ICompletionAttestation {
  confirmedAt: Date;
  confirmedBy: Types.ObjectId;
  attachments?: string[];
  notes?: string;
}

export interface IBookingScheduleSnapshot {
  scheduledStartDate?: Date;
  scheduledExecutionEndDate?: Date;
  scheduledBufferStartDate?: Date;
  scheduledBufferEndDate?: Date;
  scheduledBufferUnit?: "hours" | "days";
  scheduledStartTime?: string;
  scheduledEndTime?: string;
  assignedTeamMembers?: Types.ObjectId[];
  resourcePlan?: { resourceId: Types.ObjectId; days: Date[] }[];
  /** Zone the proposed start was built in (reschedule proposals only). */
  scheduleTimeZone?: string;
  /** Renovation RFQ preparation computed for a reschedule proposal. */
  preparationSchedule?: { startDate: Date; endDate: Date; resources: Types.ObjectId[] };
}

export interface IBooking extends Document {
  _id: Types.ObjectId;
  // Core references
  customer: Types.ObjectId; // Reference to User (customer)
  bookingType: BookingType; // 'professional' or 'project'
  professional?: Types.ObjectId; // Reference to User (professional) - for direct bookings
  project?: Types.ObjectId; // Reference to Project - for project bookings
  /**
   * Service configuration resolved at booking time. Professional (direct)
   * bookings have no project, so this is the only way the invoice layer can
   * re-evaluate the configured VAT rules (e.g. reduced rates) at billing time.
   */
  serviceConfigurationId?: string;

  checkoutRevision?: number;
  // Status and lifecycle
  status: BookingStatus;
  statusBeforeDispute?: BookingStatus;
  statusHistory: {
    status: BookingStatus;
    timestamp: Date;
    updatedBy?: Types.ObjectId;
    note?: string;
  }[];

  // RFQ (Request for Quote) data
  rfqData: {
    serviceType: string; // What service is needed
    description: string; // Detailed description of the work needed
    answers: IRFQAnswer[]; // Answers to project/professional-specific questions
    preferredStartDate?: Date;
    preferredStartTime?: string; // stored wall clock HH:mm, no implied zone
    urgency?: 'low' | 'medium' | 'high' | 'urgent';
    budget?: {
      min?: number;
      max?: number;
      currency: string;
    };
    attachments?: string[]; // S3 URLs for uploaded files
    additionalNotes?: string;
  };

  // Quote from professional (legacy simple quote)
  quote?: IQuote;

  // New quotation system
  quotationNumber?: string;
  quoteVersions: IQuoteVersion[];
  currentQuoteVersion?: number;
  /** Version the customer actually accepted; absent for legacy bookings. */
  acceptedQuoteVersion?: number;
  acceptedQuotationNumber?: string;
  /** Immutable booking-time terms snapshot. Captured only at mutation boundaries. */
  bookingSnapshot?: IBookingSnapshot;
  rfqResponse?: { action: 'accepted' | 'rejected'; respondedAt: Date; respondedBy?: Types.ObjectId; rejectionReason?: string };
  rfqDeadline?: Date;
  rfqRemindersSent: number;
  lastReminderSentAt?: Date;
  customerRejectionReason?: string;
  milestonePayments?: IBookingMilestone[];
  /**
   * CodeRabbit round 5: a refund request holding this lease is computing and
   * issuing its refund. Milestone completion waits until it ends or expires,
   * so a milestone completed mid-refund is never refunded.
   */
  refundLease?: { holder?: string; until?: Date };
  /** Per-payment discount snapshots (see IPaymentDiscountLedgerEntry). Not selected by default. */
  paymentDiscountLedger?: IPaymentDiscountLedgerEntry[];
  selectedSubprojectIndex?: number;
  selectedExtraOptions?: { extraOptionId: string; bookedPrice: number }[];
  checkoutSnapshot?: {
    pricingType: 'fixed' | 'unit';
    unitAmount: number;
    quantity: number;
    unit?: string;
    baseSubtotal: number;
    extraOptionsTotal: number;
    totalAmount: number;
    currency: string;
    selectedOptions: {
      extraOptionId: string;
      name: string;
      unitPrice: number;
      quantity: number;
      totalPrice: number;
    }[];
  };
  /**
   * Frozen quantity/duration captured at checkout. Written and read on the
   * top-level booking document (not inside `bookingSnapshot`).
   */
  scheduleSnapshot?: {
    quantity?: number;
    executionDuration?: { value: number; unit: 'hours' | 'days' };
    preparationDuration?: { value: number; unit: 'hours' | 'days' };
    bufferDuration?: { value: number; unit: 'hours' | 'days' };
    version?: number;
  };
  vatDecision?: {
    action: 'standard_rate' | 'reduced_rate' | 'rfq';
    country?: string;
    standardRate: number;
    appliedRate: number;
    reducedRate?: number;
    reverseCharge?: boolean;
    vatLabel?: string;
    exemptFromBelgianReverseCharge?: boolean;
    propertyNature?: 'movable' | 'immovable';
    explanation?: string;
    matchedRuleText?: string;
    ruleGroup?: string;
    answers?: { fieldName: string; value: any }[];
  };

  // Booking location (customer's location from their profile)
  location: {
    type: 'Point';
    coordinates: [number, number]; // [longitude, latitude]
    address?: string;
    city?: string;
    country?: string;
    postalCode?: string;
  };

  // Payment information
  payment?: {
    // Core payment info
    amount: number;
    milestoneIndex?: number;
    currency: string;
    method?: 'card' | 'bank_transfer' | 'cash';
    status: 'pending' | 'authorized' | 'completed' | 'failed' | 'refunded' | 'partially_refunded' | 'disputed';

    // Stripe Payment Intent fields
    stripePaymentIntentId?: string;
    stripeClientSecret?: string;
    stripeChargeId?: string;
    benefitsAppliedIntentId?: string;
    pointsAppliedIntentId?: string;
    discountCodeAppliedIntentId?: string;
    stripeTransferId?: string;
    stripeDestinationPayment?: string;
    transferCurrency?: string;
    transferAmount?: number;
    transferStatus?: 'pending' | 'succeeded' | 'failed';
    transferIdempotencyKey?: string;
    transferAttempt?: number;
    transferFailureReason?: string;
    transferAttemptedAt?: Date;
    /**
     * Request of a transfer attempt whose outcome is unknown (network error,
     * Stripe 5xx). A retry resends exactly this request under the stored
     * idempotency key until it is recorded or definitively rejected.
     */
    transferPendingAmount?: number;
    transferPendingCurrency?: string;
    transferPendingDestination?: string;
    /** Charge id, or "platform-balance" for a platform-funded transfer. */
    transferPendingSource?: string;
    transferPendingGross?: number;
    transferPendingVat?: number;
    /**
     * Round 6 A: the part of the payout its charge could not fund, sent from
     * the platform balance as its own transfer (minor units).
     */
    balanceTopUpTransferId?: string;
    balanceTopUpAmount?: number;
    balanceTopUpCurrency?: string;
    balanceTopUpAttempt?: number;
    /** Part of the main transfer reversed by later refunds (minor units). */
    transferReversedAmount?: number;
    /** Part of the top-up reversed by later refunds (minor units). */
    balanceTopUpReversedAmount?: number;
    /** Background payout retry: next due time and failed attempts (backoff). */
    payoutRetryAt?: Date;
    payoutRetryCount?: number;
    /**
     * A milestone booking ended by a refund request without cash to refund:
     * its paid milestones are still owed to the professional.
     */
    milestonePayoutDue?: boolean;
    /** Round 7 B: a completed booking whose payout failed; retried until it succeeds. */
    completionPayoutDue?: boolean;

    // Financial breakdown
    stripeFeeAmount?: number;
    platformCommission?: number;
    commissionPercent?: number;
    professionalPayout?: number;
    /** Supplier VAT paid out with the professional payout (self-billing). */
    professionalPayoutVat?: number;
    /** Gross amount paid out to the professional for the booking service (all milestones), booking currency. */
    payoutTransferredGross?: number;
    payoutTransferredVat?: number;
    extraCostProfessionalPayoutVat?: number;
    netAmount?: number;
    vatAmount?: number;
    vatRate?: number;
    totalWithVat?: number;
    reverseCharge?: boolean;
    vatBreakdown?: VatBreakdownLine[];

    // Multi-currency support
    originalCurrency?: string;
    fxRate?: number;
    fxProvider?: 'stripe' | 'fixera';

    // Payment timeline
    authorizedAt?: Date;
    capturedAt?: Date;
    transferredAt?: Date;
    paidAt?: Date;
    refundedAt?: Date;
    disputeOpenedAt?: Date;
    failedAt?: Date;
    canceledAt?: Date;

    // Refund
    refundAmount?: number;
    refundReason?: string;
    refundOperationKey?: string;
    /** A refund attempt of this operation whose outcome is unknown (see executeRefund). */
    unresolvedRefundOperationKey?: string;
    unresolvedRefundVersion?: string;
    unresolvedRefundAmount?: number;
    refundSource?: 'professional' | 'platform' | 'mixed';
    refundNotes?: string;
    disputeId?: string;
    disputeReason?: string;
    disputeAmountPending?: number;
    disputeStatus?: string;

    // Extra cost payment (separate payment intent for positive extra costs)
    extraCostStripePaymentIntentId?: string;
    extraCostClientSecret?: string;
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
    extraCostStatus?: 'pending' | 'succeeded' | 'failed' | 'refunded';
    extraCostPaymentSucceeded?: boolean;
    extraCostPaidAt?: Date;
    extraCostFailedAt?: Date;
    extraCostStripeChargeId?: string;
    extraCostTransferId?: string;
    extraCostTransferStatus?: 'pending' | 'succeeded' | 'failed';
    extraCostTransferFailureReason?: string;
    extraCostTransferAttemptedAt?: Date;
    /**
     * Persisted obligation to refund a negative extra-cost adjustment. Written
     * atomically with `status:"completed"` so a failed provider call remains
     * retryable; cleared only after the refund is recorded.
     */
    extraCostRefundPending?: {
      amount: number;
      reason: string;
      actorId?: Types.ObjectId;
      notifyAutoAccept?: boolean;
      requestedAt: Date;
      processingAt?: Date;
      /** Stable logical identity of this refund obligation. */
      obligationId?: string;
      /** Fencing token for the attempt that currently owns the lease. */
      claimId?: string;
      /** Provider refund id once an accepted/recorded refund is known. */
      providerRefundId?: string;
    };

    invoiceNumber?: string;
    invoiceUrl?: string;
    invoiceUblUrl?: string;
    invoiceGeneratedAt?: Date;
    peppolDispatchStatus?: PeppolDispatchStatus;
    peppolDispatchReason?: string;
    peppolDispatchReference?: string;
    peppolDispatchedAt?: Date;
    /** Last retry attempt, so still-stuck dispatches rotate behind ones without a turn yet. */
    peppolRetriedAt?: Date;
    supplierPeppolDispatchStatus?: PeppolDispatchStatus;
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
    creditNotePeppolDispatchStatus?: PeppolDispatchStatus;
    creditNotePeppolDispatchReason?: string;
    creditNotePeppolDispatchReference?: string;
    creditNoteGenerationClaim?: string;
    refundInvoiceRetryAt?: Date;
    supplierInvoiceGenerationClaim?: string;
    supplierCreditNoteNumber?: string;
    supplierCreditNoteUrl?: string;
    supplierCreditNoteUblUrl?: string;
    supplierCreditNoteGeneratedAt?: Date;
    supplierCreditNoteRelatedInvoiceNumber?: string;
    supplierCreditNotePeppolDispatchStatus?: PeppolDispatchStatus;
    supplierCreditNotePeppolDispatchReason?: string;
    supplierCreditNotePeppolDispatchReference?: string;
    invoiceArtifactHistory?: InvoiceArtifactHistoryEntry[];
    invoiceSettlementBasis?: InvoiceSettlementBasis;
    refundCreditLedger?: RefundCreditFact[];

    // Auto-discount breakdown
    discount?: {
      loyaltyTier: string;
      loyaltyPercentage: number;
      loyaltyAmount: number;
      repeatBuyerPercentage: number;
      repeatBuyerAmount: number;
      pointsReservationKey?: string;
      pointsRedeemed: number;
      pointsDiscountAmount: number;
      codeDiscountAmount?: number;
      referralDiscountAmount?: number;
      referralId?: Types.ObjectId;
      referralReservationToken?: string;
      codeId?: mongoose.Types.ObjectId;
      codeLabel?: string;
      totalDiscount: number;
      originalAmount: number;
    };
  };

  // Scheduling
  scheduledStartDate?: Date;
  scheduledExecutionEndDate?: Date;
  scheduledBufferStartDate?: Date;
  scheduledBufferEndDate?: Date;
  scheduledBufferUnit?: "hours" | "days";
  scheduledStartTime?: string;
  scheduledEndTime?: string;
  /** IANA zone recorded with the schedule; absent/null for legacy wall-clock data. */
  scheduleTimeZone?: string;
  /**
   * Renovation RFQ intake: planned when the RFQ is submitted for the project's
   * intake team; blocks [startDate, bufferEndDate) on their calendars.
   */
  intakeSchedule?: {
    startDate: Date;
    endDate: Date;
    bufferEndDate?: Date;
    resources: Types.ObjectId[];
    timeZone?: string;
    scheduledAt?: Date;
    /** Absent on intakes planned before the professional could respond: read as "requested". */
    status?: IntakeStatus;
    acceptedAt?: Date;
    cancelledAt?: Date;
    cancelledBy?: Types.ObjectId;
    /** declined: the professional went straight to a quotation; rejected: the RFQ was rejected. */
    cancellationKind?: 'declined' | 'cancelled' | 'rejected';
    cancellationReason?: string;
    /** When the professional got the "quotation request" notification at the intake start. */
    quotationRequestedAt?: Date;
    /** Its email or push failed: not tried again before this moment. */
    quotationRetryAt?: Date;
    rescheduleRequest?: IIntakeRescheduleRequest;
  };
  /**
   * Renovation (Fixtract-managed planning): the accepted quotation's
   * preparation time for the planning team. Shown once paid; never blocks.
   */
  preparationSchedule?: {
    startDate: Date;
    endDate: Date;
    resources: Types.ObjectId[];
  };
  actualStartDate?: Date;
  actualEndDate?: Date;
  rescheduleRequest?: {
    status: 'pending' | 'accepted' | 'declined' | 'disputed';
    requestedBy: Types.ObjectId;
    requestedAt: Date;
    reason: string;
    description?: string;
    note?: string;
    previousSchedule?: IBookingScheduleSnapshot;
    proposedSchedule: IBookingScheduleSnapshot;
    respondedAt?: Date;
    respondedBy?: Types.ObjectId;
    responseNote?: string;
  };
  rescheduleHistory?: {
    requestedBy: Types.ObjectId;
    requestedAt: Date;
    reason: string;
    description?: string;
    note?: string;
    previousSchedule?: IBookingScheduleSnapshot;
    proposedSchedule: IBookingScheduleSnapshot;
    status: 'accepted' | 'declined' | 'disputed' | 'auto_cancelled';
    respondedAt?: Date;
    respondedBy?: Types.ObjectId;
    responseNote?: string;
  }[];
  warrantyCoverage?: {
    duration: { value: number; unit: 'months' | 'years' };
    startsAt?: Date;
    endsAt?: Date;
    source?: 'quote' | 'project_subproject';
  };

  // Team members (for project bookings)
  assignedTeamMembers?: Types.ObjectId[]; // References to User (employees)

  // Per-resource execution plan (professional-managed planning board)
  resourcePlan?: {
    resourceId: Types.ObjectId;
    days: Date[];
  }[];

  customerBlocks?: {
    dates?: { date: Date; reason?: string }[];
    windows?: {
      date: Date;
      startTime: string;
      endTime: string;
      reason?: string;
    }[];
  };

  // Communication
  messages?: {
    senderId: Types.ObjectId;
    message: string;
    timestamp: Date;
    attachments?: string[];
  }[];

  // Reviews and ratings (after completion)
  customerReview?: {
    communicationLevel: number; // 1-5
    valueOfDelivery: number; // 1-5
    qualityOfService: number; // 1-5
    comment?: string;
    images?: string[]; // Up to 2 S3 image URLs
    reviewedAt: Date;
    reply?: {
      comment: string;
      repliedAt: Date;
    };
    isHidden?: boolean;
    hiddenBy?: Types.ObjectId;
    hiddenAt?: Date;
    unhiddenBy?: Types.ObjectId;
    unhiddenAt?: Date;
  };
  professionalReview?: {
    rating: number; // 1-5
    comment?: string;
    reviewedAt: Date;
  };

  // Cancellation
  cancellation?: {
    cancelledBy: Types.ObjectId; // User who cancelled
    reason: string;
    adminResolutionNote?: string;
    /**
     * Invoice-facing refund description when no admin note exists: the
     * negotiated note or the requester's description (negotiated and dispute
     * refunds). Rendered under the refund block of the remainder invoice.
     */
    refundNote?: string;
    cancelledAt: Date;
    refundAmount?: number;
  };

  // No-show (e.g. customer cancels citing professional no-show). Drives the No-show KPI.
  noShow?: {
    markedAt: Date;
    markedBy?: Types.ObjectId;
    reason?: string;
    source?: string;
  };

  // Professional completion attestation
  completionAttestation?: ICompletionAttestation;

  // Extra costs declared by professional at completion
  extraCosts?: IExtraCost[];
  extraCostStatus?: ExtraCostStatus;
  extraCostTotal?: number;

  // Dispute
  dispute?: {
    raisedBy: Types.ObjectId;
    reason: string;
    description: string;
    raisedAt: Date;
    resolvedAt?: Date;
    refundPending?: boolean;
    refundRequestedAmount?: number;
    resolution?: string;
    resolvedBy?: Types.ObjectId; // Admin who resolved
    adminAdjustedAmount?: number;
    slaDeadline?: Date;
    slaBreachNotifiedAt?: Date;
    type?: 'extra_costs' | 'reschedule' | 'completion_request' | 'warranty_claim' | 'warranty_resolve' | 'refund_request' | 'in_progress';
    attachments?: string[];
    resolutionAttachments?: string[];
  };

  // Post-booking questions (filled after booking is confirmed)
  postBookingData?: {
    questionId: string;
    question: string;
    answer: string;
    fieldType?: string;
    options?: string[];
  }[];
  postBookingSubmittedAt?: Date;
  postBookingSubmittedBy?: Types.ObjectId;
  /**
   * Later-provenance capture of the question definitions a customer actually
   * answered when the booking snapshot had no post-booking question section.
   * Kept separate from `bookingSnapshot` so a question created after booking
   * is never presented as an original snapshot fact.
   */
  postBookingQuestionSnapshot?: {
    capturedAt: Date;
    source: 'post_booking_submission';
    questions: IBookingSnapshotQuestion[];
  };

  // Metadata
  bookingNumber: string; // Unique booking reference number (e.g., BK-2024-001234)
  notes?: string; // Internal notes
  /** Terminal-state calendar release did not complete; retried on the next save. */
  calendarReleasePending?: boolean;
  /** Unpaid schedule hold lease (quotation flow): it stops blocking after this. */
  scheduleHoldExpiresAt?: Date;
  /**
   * Paid after the schedule hold expired and another booking took the dates
   * meanwhile: the dates no longer block anyone and the parties must agree a
   * new start date through the reschedule flow.
   */
  needsNewStartDate?: boolean;
  /**
   * Renovation with offline planning: the start date comes from the accepted
   * quotation and the schedule is shown without blocking any calendar (the
   * professional blocks resources by hand).
   */
  offlinePlanning?: boolean;
  /** A started partial-refund cancellation retains only its historical resource plan. */
  refundPreservesPastPlanning?: boolean;
  professionalCompletedAt?: Date;
  notificationReminders?: {
    unfinishedCheckoutLastSentAt?: Date;
    unfinishedCheckoutCount?: number;
    rescheduleLastSentAt?: Date;
    rescheduleCount?: number;
    refundLastSentAt?: Date;
    refundCount?: number;
    completionLastSentAt?: Date;
    completionCount?: number;
    completionExtraDueLastSentAt?: Date;
    completionExtraDueCount?: number;
    reviewLastSentAt?: Date;
    reviewRemindersSent?: number;
    rfqPendingLastSentAt?: Date;
    rfqPendingCount?: number;
    notStartedLastSentAt?: Date;
    notStartedCount?: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

const TIME_24H_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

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

/**
 * Booking-time snapshot of the selected project/package/terms/questions.
 * Nested facts are stored as a validated whitelist (see utils/bookingDetails/
 * snapshot.ts); the schema is intentionally permissive so legacy documents and
 * future additive facts never block a save. It is only written at mutation
 * boundaries, never on GET, and never overwritten once captured.
 */
const BookingSnapshotSchema = new Schema(
  {
    capturedAt: { type: Date, required: true },
    source: {
      type: String,
      enum: ['booking_creation', 'schedule_selection', 'direct_quotation_creation'],
      required: true,
    },
    project: { type: Schema.Types.Mixed },
    questions: { type: Schema.Types.Mixed },
    schedule: { type: Schema.Types.Mixed },
    location: { type: Schema.Types.Mixed },
    selectedSubprojectIndex: { type: Number, min: 0 },
    selectedSubproject: { type: Schema.Types.Mixed },
    selectedExtraOptions: { type: [Schema.Types.Mixed], default: undefined },
    checkoutSnapshot: { type: Schema.Types.Mixed },
    scheduleSnapshot: { type: Schema.Types.Mixed },
    parties: { type: Schema.Types.Mixed },
    serviceConfigurationId: { type: String, maxlength: 64 },
  },
  { _id: false },
);

const QuoteCustomerTotalsSchema = new Schema(
  {
    commissionPercent: { type: Number, min: 0 },
    professionalNetAmount: { type: Number, min: 0 },
    customerNetAmount: { type: Number, min: 0 },
    amountBeforeDiscounts: { type: Number, min: 0 },
    vatAmount: { type: Number, min: 0 },
    vatBreakdown: { type: [Schema.Types.Mixed], default: undefined },
    vatRate: { type: Number, min: 0, max: 100 },
    totalWithVat: { type: Number, min: 0 },
    totalAmount: { type: Number, min: 0 },
    currency: { type: String, maxlength: 10 },
    recordedAt: { type: Date },
    discount: { type: Schema.Types.Mixed },
  },
  { _id: false },
);

const QuoteServiceLocationSchema = new Schema(
  {
    country: { type: String, maxlength: 50 },
    address: { type: String, maxlength: 500 },
    city: { type: String, maxlength: 200 },
    postalCode: { type: String, maxlength: 50 },
    coordinates: { type: [Number], default: undefined },
  },
  { _id: false },
);

/** Renovation RFQ: the planning team's quoted preparation (shown, never blocking). */
const PreparationScheduleSchema = new Schema({
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  resources: [{ type: Schema.Types.ObjectId, ref: 'User' }],
}, { _id: false });

function quoteNeedsPreparation(this: { executionStartDate?: string }) {
  return !this?.executionStartDate;
}

const BookingSchema = new Schema({
  // Core references
  customer: {
    type: Schema.Types.ObjectId,
    ref: 'User',
    required: [true, 'Customer reference is required'],
    index: true
  },
  bookingType: {
    type: String,
    enum: ['professional', 'project'],
    required: [true, 'Booking type is required']
  },
  professional: {
    type: Schema.Types.ObjectId,
    ref: 'User',
    required: function(this: IBooking) {
      return this.bookingType === 'professional';
    },
    index: true
  },
  project: {
    type: Schema.Types.ObjectId,
    ref: 'Project',
    required: function(this: IBooking) {
      return this.bookingType === 'project';
    },
    index: true
  },

  // Status and lifecycle
  status: {
    type: String,
    enum: ['rfq', 'rfq_accepted', 'draft_quote', 'quoted', 'quote_accepted', 'quote_rejected', 'payment_pending', 'booked', 'rescheduling_requested', 'in_progress', 'professional_completed', 'completed', 'cancelled', 'dispute', 'refunded'],
    default: 'rfq',
    required: true,
    index: true
  },
  statusBeforeDispute: {
    type: String,
    enum: ['rfq', 'rfq_accepted', 'draft_quote', 'quoted', 'quote_accepted', 'quote_rejected', 'payment_pending', 'booked', 'rescheduling_requested', 'in_progress', 'professional_completed', 'completed', 'cancelled', 'dispute', 'refunded'],
  },
  checkoutRevision: { type: Number, default: 0 },
  statusHistory: [{
    status: {
      type: String,
      enum: ['rfq', 'rfq_accepted', 'draft_quote', 'quoted', 'quote_accepted', 'quote_rejected', 'payment_pending', 'booked', 'rescheduling_requested', 'in_progress', 'professional_completed', 'completed', 'cancelled', 'dispute', 'refunded'],
      required: true
    },
    timestamp: {
      type: Date,
      // Recorded by status writers; legacy hydration must stay undated.
    },
    updatedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User'
    },
    note: {
      type: String,
      maxlength: 500
    }
  }],

  // RFQ data
  rfqData: {
    serviceType: {
      type: String,
      required: [true, 'Service type is required'],
      trim: true,
      maxlength: 200
    },
    description: {
      type: String,
      required: [true, 'Description is required'],
      trim: true,
      maxlength: 2000
    },
    answers: [{
      questionId: { type: String },
      question: {
        type: String,
        required: true,
        maxlength: 500
      },
      answer: {
        type: String,
        required: true,
        maxlength: 1000
      },
      fieldType: {
        type: String,
        enum: ['text', 'number', 'date', 'dropdown', 'checkbox', 'file']
      }
    }],
    preferredStartDate: {
      type: Date
    },
    preferredStartTime: {
      type: String,
      trim: true,
      match: [TIME_24H_REGEX, "Invalid time format. Expected HH:mm"],
    },
    urgency: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent'],
      default: 'medium'
    },
    budget: {
      min: { type: Number, min: 0 },
      max: { type: Number, min: 0 },
      currency: {
        type: String,
        default: 'EUR',
        enum: ['USD', 'EUR', 'GBP', 'CAD', 'AUD']
      }
    },
    attachments: [{
      type: String // S3 URLs
    }],
    additionalNotes: { type: String, trim: true, maxlength: 2000 },
  },

  // Quote
  quote: {
    amount: {
      type: Number,
      required: function(this: IBooking) {
        // Legacy quote.amount is not required when using the new quoteVersions system
        if (this.quoteVersions && this.quoteVersions.length > 0) return false;
        const noQuoteStatuses = ['rfq', 'rfq_accepted', 'draft_quote', 'cancelled'];
        return !noQuoteStatuses.includes(this.status);
      },
      min: 0
    },
    currency: {
      type: String,
      enum: ['USD', 'EUR', 'GBP', 'CAD', 'AUD'],
      default: 'EUR'
    },
    description: {
      type: String,
      maxlength: 1000
    },
    breakdown: [{
      item: { type: String, required: true, maxlength: 200 },
      quantity: { type: Number, min: 0 },
      unitPrice: { type: Number, min: 0 },
      totalPrice: { type: Number, required: true, min: 0 }
    }],
    validUntil: {
      type: Date
    },
    termsAndConditions: {
      type: String,
      maxlength: 2000
    },
    estimatedDuration: {
      type: String,
      maxlength: 100
    },
    submittedAt: {
      type: Date
    },
    submittedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User'
    }
  },

  // New quotation system
  quotationNumber: {
    type: String
  },
  quoteVersions: [{
    version: { type: Number, required: true },
    quotationNumber: { type: String, required: true },
    scope: { type: String, required: true, minlength: 10, maxlength: 100 },
    warrantyDuration: {
      value: { type: Number, required: true, min: 0 },
      unit: { type: String, enum: ['months', 'years'], required: true }
    },
    materialsIncluded: { type: Boolean, default: false },
    materials: [{
      name: { type: String, required: true, maxlength: 200 },
      quantity: { type: Number, min: 0 },
      unit: { type: String, maxlength: 50 },
      description: { type: String, maxlength: 500 }
    }],
    description: { type: String, required: true, maxlength: 5000 },
    pricingLines: [{
      description: { type: String, required: true, maxlength: 500 },
      price: { type: Number, required: true, min: 0 },
      vatRate: { type: Number, required: true, min: 0, max: 100 },
      vatCountry: { type: String, maxlength: 50 },
      vatLabel: { type: String, maxlength: 200 },
    }],
    totalAmount: { type: Number, required: true, min: 0 },
    currency: { type: String, enum: ['USD', 'EUR', 'GBP', 'CAD', 'AUD'], default: 'EUR' },
    milestones: [{
      title: { type: String, required: true, maxlength: 200 },
      amount: { type: Number, required: true, min: 0 },
      description: { type: String, maxlength: 500 },
      dueCondition: {
        type: String,
        enum: ['on_start', 'on_milestone_start', 'on_milestone_completion', 'custom_date'],
        required: true
      },
      customDueDate: { type: Date },
      order: { type: Number, required: true },
      status: { type: String, enum: ['pending', 'invoiced', 'paid', 'overdue'], default: 'pending' },
    }],
    // A quote with an execution start date (offline renovation planning)
    // has no preparation time.
    preparationDuration: {
      value: { type: Number, required: quoteNeedsPreparation, min: 0 },
      unit: { type: String, enum: ['hours', 'days'], required: quoteNeedsPreparation }
    },
    executionStartDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    executionDuration: {
      value: { type: Number, required: true, min: 0 },
      unit: { type: String, enum: ['hours', 'days'], required: true }
    },
    bufferDuration: {
      value: { type: Number, min: 0 },
      unit: { type: String, enum: ['hours', 'days'] }
    },
    validUntil: { type: Date, required: true },
    // Writers set this explicitly; hydration must not manufacture a legacy date.
    createdAt: { type: Date },
    changeNote: { type: String, maxlength: 500 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    rejectedAt: { type: Date },
    rejectionReason: { type: String, maxlength: 1000 },
    rejectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    customerTotals: { type: QuoteCustomerTotalsSchema },
    serviceLocation: { type: QuoteServiceLocationSchema },
    firstPossibleStart: { type: Date },
    vatDetermination: {
      type: new Schema({
        customerType: { type: String, enum: ['B2B', 'B2C'] },
        article47Class: { type: String, default: null },
        vatAddressType: { type: String },
        vatCountry: { type: String },
        reverseCharge: { type: Boolean },
      }, { _id: false }),
    },
  }],
  currentQuoteVersion: { type: Number },
  acceptedQuoteVersion: { type: Number, min: 1 },
  acceptedQuotationNumber: { type: String, maxlength: 100 },
  bookingSnapshot: { type: BookingSnapshotSchema },
  rfqResponse: {
    action: { type: String, enum: ['accepted', 'rejected'] },
    respondedAt: { type: Date },
    respondedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    rejectionReason: { type: String, maxlength: 500 }
  },
  rfqDeadline: { type: Date },
  rfqRemindersSent: { type: Number, default: 0 },
  lastReminderSentAt: { type: Date },
  customerRejectionReason: { type: String, maxlength: 1000 },
  milestonePayments: [{
    title: { type: String, required: true, maxlength: 200 },
    amount: { type: Number, required: true, min: 0 },
    description: { type: String, maxlength: 500 },
    dueCondition: {
      type: String,
      enum: ['on_start', 'on_milestone_start', 'on_milestone_completion', 'custom_date'],
      required: true
    },
    customDueDate: { type: Date },
    order: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'invoiced', 'paid', 'overdue'], default: 'pending' },
    workStatus: { type: String, enum: ['pending', 'in_progress', 'completed'], default: 'pending' },
    stripePaymentIntentId: { type: String },
    paidStripePaymentIntentId: { type: String },
    // 19D round 3b: each paid milestone is paid out on its own charge.
    payoutTransferId: { type: String },
    payoutTransferAmount: { type: Number, min: 0 },
    payoutTransferCurrency: { type: String },
    payoutGross: { type: Number, min: 0 },
    payoutVat: { type: Number, min: 0 },
    payoutTransferredAt: { type: Date },
    payoutAttempt: { type: Number, min: 0 },
    payoutPendingAmount: { type: Number, min: 0 },
    payoutPendingCurrency: { type: String },
    payoutPendingGross: { type: Number, min: 0 },
    payoutPendingVat: { type: Number, min: 0 },
    payoutPendingDestination: { type: String },
    payoutPendingSettled: { type: Number, min: 0 },
    payoutReversedAt: { type: Date },
    payoutReversedTransferIds: { type: [String], default: undefined },
    refundedAmount: { type: Number, min: 0 },
    refundedNetAmount: { type: Number, min: 0 },
    payoutTopUpTransferId: { type: String },
    payoutTopUpAmount: { type: Number, min: 0 },
    payoutTopUpCurrency: { type: String },
    payoutTransferReversedAmount: { type: Number, min: 0 },
    payoutTopUpReversedAmount: { type: Number, min: 0 },
    payoutReversalKeys: { type: [String], default: undefined },
    payoutReversalFailures: {
      type: [{
        _id: false,
        operationKey: { type: String, required: true },
        amount: { type: Number, min: 0, required: true },
        currency: { type: String },
        reason: { type: String, maxlength: 500 },
        failedAt: { type: Date, required: true },
      }],
      default: undefined,
    },
    refundOperationKeys: { type: [String], default: undefined },
    stripeClientSecret: { type: String },
    startedAt: { type: Date },
    completedAt: { type: Date },
    paidAt: { type: Date }
  }],
  refundLease: {
    type: new Schema({ holder: { type: String, maxlength: 100 }, until: { type: Date } }, { _id: false }),
    default: undefined,
  },
  // Customer-only financial history: excluded from default reads so booking
  // payloads never carry it; the savings read model selects it explicitly.
  // No default, so loading a booking without it and saving never rewrites it.
  paymentDiscountLedger: {
    type: [{
      netAmount: { type: Number },
      vatAmount: { type: Number },
      totalWithVat: { type: Number },
      platformCommission: { type: Number },
      professionalPayout: { type: Number },
      vatRate: { type: Number },
      reverseCharge: { type: Boolean },

      paymentIntentId: { type: String, required: true },
      milestoneIndex: { type: Number, min: 0 },
      currency: { type: String },
      originalAmount: { type: Number, default: 0 },
      loyaltyAmount: { type: Number, default: 0 },
      repeatBuyerAmount: { type: Number, default: 0 },
      pointsDiscountAmount: { type: Number, default: 0 },
      referralDiscountAmount: { type: Number },
      codeDiscountAmount: { type: Number, default: 0 },
      totalDiscount: { type: Number, default: 0 },
      recordedAt: { type: Date, required: true },
      _id: false,
    }],
    select: false,
    default: undefined,
  },
  selectedSubprojectIndex: {
    type: Number,
    min: 0,
    validate: {
      validator: Number.isInteger,
      message: 'selectedSubprojectIndex must be an integer',
    },
  },
  selectedExtraOptions: [{
    extraOptionId: { type: String, required: true },
    bookedPrice: { type: Number, required: true, min: 0 },
  }],
  serviceConfigurationId: { type: String, maxlength: 64 },
  // Nested fields are not required: legacy RFQ bookings may only store currency.
  // Handlers sanitize incomplete snapshots before save when totals are missing.
  checkoutSnapshot: {
    pricingType: { type: String, enum: ['fixed', 'unit'] },
    unitAmount: { type: Number, min: 0 },
    quantity: { type: Number, min: 0 },
    unit: { type: String, maxlength: 50 },
    baseSubtotal: { type: Number, min: 0 },
    extraOptionsTotal: { type: Number, min: 0 },
    totalAmount: { type: Number, min: 0 },
    currency: { type: String, default: 'EUR' },
    selectedOptions: [{
      extraOptionId: { type: String },
      name: { type: String },
      unitPrice: { type: Number, min: 0 },
      quantity: { type: Number, min: 0 },
      totalPrice: { type: Number, min: 0 },
    }],
  },
  // Frozen scheduling inputs. Without an explicit top-level path, Mongoose
  // strict mode drops the value written by createBooking.
  scheduleSnapshot: {
    quantity: { type: Number, min: 0 },
    executionDuration: {
      value: { type: Number, min: 0 },
      unit: { type: String, enum: ['hours', 'days'] },
    },
    preparationDuration: {
      value: { type: Number, min: 0 },
      unit: { type: String, enum: ['hours', 'days'] },
    },
    bufferDuration: {
      value: { type: Number, min: 0 },
      unit: { type: String, enum: ['hours', 'days'] },
    },
    version: { type: Number },
  },
  vatDecision: {
    action: { type: String, enum: ['standard_rate', 'reduced_rate', 'rfq'], required: true },
    country: { type: String },
    standardRate: { type: Number, required: true, min: 0, max: 100 },
    appliedRate: { type: Number, required: true, min: 0, max: 100 },
    reducedRate: { type: Number, min: 0, max: 100 },
    reverseCharge: { type: Boolean },
    vatLabel: { type: String },
    exemptFromBelgianReverseCharge: { type: Boolean },
    propertyNature: { type: String, enum: ['movable', 'immovable'] },
    explanation: { type: String, maxlength: 1000 },
    matchedRuleText: { type: String, maxlength: 1000 },
    ruleGroup: { type: String },
    answers: [{
      fieldName: { type: String, required: true },
      value: { type: Schema.Types.Mixed },
    }],
  },

  // Location
  location: {
    type: {
      type: String,
      enum: ['Point'],
      default: 'Point'
    },
    coordinates: {
      type: [Number], // [longitude, latitude]
      required: [true, 'Location coordinates are required'],
      validate: {
        validator: function(v: number[]) {
          return v.length === 2 &&
                 v[0] >= -180 && v[0] <= 180 && // longitude
                 v[1] >= -90 && v[1] <= 90;     // latitude
        },
        message: 'Invalid coordinates format. Expected [longitude, latitude]'
      }
    },
    address: { type: String, maxlength: 200 },
    city: { type: String, maxlength: 100 },
    country: { type: String, maxlength: 100 },
    postalCode: { type: String, maxlength: 20 }
  },

  // Payment
  payment: {
    // Core payment info
    amount: { type: Number, min: 0 },
    milestoneIndex: { type: Number },
    currency: {
      type: String,
      enum: ['USD', 'EUR', 'GBP', 'CAD', 'AUD'],
      default: 'EUR'
    },
    method: {
      type: String,
      enum: ['card', 'bank_transfer', 'cash']
    },
    status: {
      type: String,
      enum: ['pending', 'authorized', 'completed', 'failed', 'refunded', 'partially_refunded', 'disputed'],
      default: 'pending'
    },

    // Stripe Payment Intent fields
    stripePaymentIntentId: { type: String },
    stripeClientSecret: { type: String },
    stripeChargeId: { type: String },
    // Checkout benefits of a paid intent, applied once each by the webhook.
    // Each effect commits with its own marker (same transaction), so a retry
    // after a partial failure finishes the missing one without repeating the
    // other: redeemed points, then discount-code usage. benefitsAppliedIntentId
    // is set when both are settled.
    benefitsAppliedIntentId: { type: String },
    pointsAppliedIntentId: { type: String },
    discountCodeAppliedIntentId: { type: String },

    // Stripe Connect transfer fields
    stripeTransferId: { type: String },
    stripeDestinationPayment: { type: String },
    transferCurrency: { type: String, enum: SUPPORTED_CURRENCIES },
    transferAmount: { type: Number, min: [0, 'transferAmount cannot be negative'] },
    transferStatus: { type: String, enum: ['pending', 'succeeded', 'failed'] },
    transferIdempotencyKey: { type: String },
    transferAttempt: { type: Number, min: 0, default: 0 },
    transferFailureReason: { type: String, maxlength: 1000 },
    transferAttemptedAt: { type: Date },
    transferPendingAmount: { type: Number, min: 0 },
    transferPendingCurrency: { type: String },
    transferPendingDestination: { type: String },
    transferPendingSource: { type: String },
    transferPendingGross: { type: Number, min: 0 },
    transferPendingVat: { type: Number, min: 0 },
    balanceTopUpTransferId: { type: String },
    balanceTopUpAmount: { type: Number, min: 0 },
    balanceTopUpCurrency: { type: String },
    balanceTopUpAttempt: { type: Number, min: 0 },
    transferReversedAmount: { type: Number, min: 0 },
    balanceTopUpReversedAmount: { type: Number, min: 0 },
    payoutRetryAt: { type: Date },
    payoutRetryCount: { type: Number, min: 0 },
    milestonePayoutDue: { type: Boolean },
    completionPayoutDue: { type: Boolean },

    // Financial breakdown
    stripeFeeAmount: { type: Number },
    platformCommission: { type: Number, default: 0 },
    // Commission percent this checkout charged (FT3-25a: invoices of direct
    // checkouts have no quote customer totals to read it from).
    commissionPercent: { type: Number, min: 0 },
    professionalPayout: { type: Number },
    // Self-billing: the professional's VAT on their payout, transferred with it
    // (13B / 25a round 3b), and the gross amount actually transferred for the
    // booking service across all milestones (19D).
    professionalPayoutVat: { type: Number, min: 0 },
    payoutTransferredGross: { type: Number, min: 0 },
    payoutTransferredVat: { type: Number, min: 0 },
    extraCostProfessionalPayoutVat: { type: Number, min: 0 },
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

    // Multi-currency support
    originalCurrency: { type: String },
    fxRate: { type: Number },
    fxProvider: {
      type: String,
      enum: ['stripe', 'fixera']
    },

    // Payment timeline
    authorizedAt: { type: Date },
    capturedAt: { type: Date },
    transferredAt: { type: Date },
    paidAt: { type: Date },
    refundedAt: { type: Date },
    disputeOpenedAt: { type: Date },
    failedAt: { type: Date },
    canceledAt: { type: Date },

    // Refund metadata
    refundAmount: { type: Number, min: 0 },
    refundReason: { type: String, maxlength: 500 },
    refundOperationKey: { type: String, maxlength: 200 },
    unresolvedRefundOperationKey: { type: String, maxlength: 200 },
    unresolvedRefundVersion: { type: String, maxlength: 260 },
    unresolvedRefundAmount: { type: Number, min: 0 },
    refundSource: {
      type: String,
      enum: ['professional', 'platform', 'mixed']
    },
    refundNotes: { type: String, maxlength: 1000 },
    disputeId: { type: String },
    disputeReason: { type: String, maxlength: 500 },
    disputeAmountPending: { type: Number },
    disputeStatus: { type: String },

    // Extra cost payment (separate payment intent for positive extra costs)
    extraCostStripePaymentIntentId: { type: String },
    extraCostClientSecret: { type: String },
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
    extraCostStatus: { type: String, enum: ['pending', 'succeeded', 'failed', 'refunded'] },
    extraCostPaymentSucceeded: { type: Boolean },
    extraCostPaidAt: { type: Date },
    extraCostFailedAt: { type: Date },
    extraCostStripeChargeId: { type: String },
    extraCostTransferId: { type: String },
    extraCostTransferStatus: { type: String, enum: ['pending', 'succeeded', 'failed'] },
    extraCostTransferFailureReason: { type: String, maxlength: 1000 },
    extraCostTransferAttemptedAt: { type: Date },
    extraCostRefundPending: {
      amount: { type: Number, min: 0 },
      reason: { type: String, maxlength: 500 },
      actorId: { type: Schema.Types.ObjectId, ref: 'User' },
      notifyAutoAccept: { type: Boolean },
      requestedAt: { type: Date },
      processingAt: { type: Date },
      obligationId: { type: String, maxlength: 100 },
      claimId: { type: String, maxlength: 100 },
      providerRefundId: { type: String, maxlength: 255 },
    },

    // Invoice
    invoiceNumber: { type: String },
    invoiceUrl: { type: String },
    invoiceUblUrl: { type: String },
    invoiceGeneratedAt: { type: Date },
    peppolDispatchStatus: { type: String, enum: PEPPOL_DISPATCH_STATUSES },
    peppolDispatchReason: { type: String },
    peppolDispatchReference: { type: String },
    peppolDispatchedAt: { type: Date },
    peppolRetriedAt: { type: Date },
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
    refundInvoiceRetryAt: { type: Date, select: false },
    supplierInvoiceGenerationClaim: { type: String },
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

    // Auto-discount breakdown
    discount: {
      loyaltyTier: { type: String },
      loyaltyPercentage: { type: Number, default: 0 },
      loyaltyAmount: { type: Number, default: 0 },
      repeatBuyerPercentage: { type: Number, default: 0 },
      repeatBuyerAmount: { type: Number, default: 0 },
      pointsRedeemed: { type: Number, default: 0 },
      // FT3 #12 round 3b: key of the points reservation made for this checkout.
      pointsReservationKey: { type: String },
      pointsDiscountAmount: { type: Number, default: 0 },
      referralDiscountAmount: { type: Number },
      codeDiscountAmount: { type: Number, default: 0 },
      referralId: { type: Schema.Types.ObjectId, ref: "Referral" },
      referralReservationToken: { type: String },
      codeId: { type: mongoose.Schema.Types.ObjectId, ref: 'DiscountCode' },
      codeLabel: { type: String },
      totalDiscount: { type: Number, default: 0 },
      originalAmount: { type: Number, default: 0 },
    }
  },

  // Scheduling
  scheduledStartDate: { type: Date },
  scheduledExecutionEndDate: { type: Date },
  scheduledBufferStartDate: { type: Date },
  scheduledBufferEndDate: { type: Date },
  scheduledBufferUnit: { type: String, enum: ["hours", "days"] },
  scheduledStartTime: {
    type: String,
    trim: true,
    match: [TIME_24H_REGEX, "Invalid time format. Expected HH:mm"],
  },
  scheduledEndTime: {
    type: String,
    trim: true,
    match: [TIME_24H_REGEX, "Invalid time format. Expected HH:mm"],
  },
  scheduleTimeZone: { type: String, trim: true, maxlength: 64 },
  intakeSchedule: {
    type: new Schema({
      startDate: { type: Date, required: true },
      endDate: { type: Date, required: true },
      bufferEndDate: { type: Date },
      resources: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      timeZone: { type: String, trim: true, maxlength: 64 },
      scheduledAt: { type: Date },
      status: { type: String, enum: ['requested', 'accepted', 'cancelled'] },
      acceptedAt: { type: Date },
      cancelledAt: { type: Date },
      cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
      cancellationKind: { type: String, enum: ['declined', 'cancelled', 'rejected'] },
      cancellationReason: { type: String, trim: true, maxlength: 1000 },
      quotationRequestedAt: { type: Date },
      quotationRetryAt: { type: Date },
      rescheduleRequest: {
        type: new Schema({
          status: { type: String, enum: ['pending', 'accepted', 'declined'], required: true },
          requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          requestedByRole: { type: String, enum: ['customer', 'professional'], required: true },
          requestedAt: { type: Date, required: true },
          reason: { type: String, trim: true, maxlength: 1000 },
          startDate: { type: Date, required: true },
          endDate: { type: Date, required: true },
          bufferEndDate: { type: Date },
          respondedAt: { type: Date },
          respondedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        }, { _id: false }),
        default: undefined,
      },
    }, { _id: false }),
    default: undefined,
  },
  preparationSchedule: {
    type: PreparationScheduleSchema,
    default: undefined,
  },
  actualStartDate: { type: Date },
  actualEndDate: { type: Date },
  rescheduleRequest: {
    status: {
      type: String,
      enum: ['pending', 'accepted', 'declined', 'disputed'],
    },
    requestedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    requestedAt: { type: Date },
    reason: { type: String, trim: true, maxlength: 500 },
    description: { type: String, trim: true, maxlength: 2000 },
    note: { type: String, trim: true, maxlength: 2000 },
    previousSchedule: {
      scheduledStartDate: { type: Date },
      scheduledExecutionEndDate: { type: Date },
      scheduledBufferStartDate: { type: Date },
      scheduledBufferEndDate: { type: Date },
      scheduledBufferUnit: { type: String, enum: ['hours', 'days'] },
      scheduledStartTime: { type: String, match: TIME_24H_REGEX },
      scheduledEndTime: { type: String, match: TIME_24H_REGEX },
      resourcePlan: { type: [{ resourceId: { type: Schema.Types.ObjectId, ref: 'User', required: true }, days: [Date] }], default: undefined },
      assignedTeamMembers: [{
        type: Schema.Types.ObjectId,
        ref: 'User',
      }],
    },
    proposedSchedule: {
      scheduledStartDate: { type: Date },
      scheduledExecutionEndDate: { type: Date },
      scheduledBufferStartDate: { type: Date },
      scheduledBufferEndDate: { type: Date },
      scheduledBufferUnit: { type: String, enum: ['hours', 'days'] },
      scheduledStartTime: { type: String, match: TIME_24H_REGEX },
      scheduledEndTime: { type: String, match: TIME_24H_REGEX },
      scheduleTimeZone: { type: String, trim: true, maxlength: 64 },
      resourcePlan: { type: [{ resourceId: { type: Schema.Types.ObjectId, ref: 'User', required: true }, days: [Date] }], default: undefined },
      assignedTeamMembers: [{
        type: Schema.Types.ObjectId,
        ref: 'User',
      }],
      /** Renovation RFQ: the preparation window computed for this proposal. */
      preparationSchedule: { type: PreparationScheduleSchema, default: undefined },
    },
    respondedAt: { type: Date },
    respondedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    responseNote: { type: String, trim: true, maxlength: 2000 },
  },
  rescheduleHistory: [{
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    requestedAt: { type: Date, required: true },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    description: { type: String, trim: true, maxlength: 2000 },
    note: { type: String, trim: true, maxlength: 2000 },
    previousSchedule: {
      scheduledStartDate: { type: Date },
      scheduledExecutionEndDate: { type: Date },
      scheduledBufferStartDate: { type: Date },
      scheduledBufferEndDate: { type: Date },
      scheduledBufferUnit: { type: String, enum: ['hours', 'days'] },
      scheduledStartTime: { type: String, match: TIME_24H_REGEX },
      scheduledEndTime: { type: String, match: TIME_24H_REGEX },
      resourcePlan: { type: [{ resourceId: { type: Schema.Types.ObjectId, ref: 'User', required: true }, days: [Date] }], default: undefined },
      assignedTeamMembers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    },
    proposedSchedule: {
      scheduledStartDate: { type: Date },
      scheduledExecutionEndDate: { type: Date },
      scheduledBufferStartDate: { type: Date },
      scheduledBufferEndDate: { type: Date },
      scheduledBufferUnit: { type: String, enum: ['hours', 'days'] },
      scheduledStartTime: { type: String, match: TIME_24H_REGEX },
      scheduledEndTime: { type: String, match: TIME_24H_REGEX },
      scheduleTimeZone: { type: String, trim: true, maxlength: 64 },
      resourcePlan: { type: [{ resourceId: { type: Schema.Types.ObjectId, ref: 'User', required: true }, days: [Date] }], default: undefined },
      assignedTeamMembers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    },
    status: { type: String, enum: ['accepted', 'declined', 'disputed', 'auto_cancelled'], required: true },
    respondedAt: {
      type: Date,
      required: function (this: any) {
        return this.status === 'accepted' || this.status === 'declined';
      },
    },
    respondedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: function (this: any) {
        return this.status === 'accepted' || this.status === 'declined';
      },
    },
    responseNote: { type: String, trim: true, maxlength: 2000 },
  }],
  warrantyCoverage: {
    duration: {
      value: { type: Number, min: 0 },
      unit: { type: String, enum: ['months', 'years'] },
    },
    startsAt: { type: Date },
    endsAt: { type: Date },
    source: { type: String, enum: ['quote', 'project_subproject'] }
  },

  // Team members
  assignedTeamMembers: [{
    type: Schema.Types.ObjectId,
    ref: 'User'
  }],

  // Per-resource execution plan (professional-managed planning board)
  resourcePlan: {
    type: [{
      resourceId: {
        type: Schema.Types.ObjectId,
        ref: 'User',
        required: true
      },
      days: { type: [Date], default: [] }
    }],
    validate: {
      validator: function (plan: Array<{ days?: Date[] }>) {
        if (!Array.isArray(plan)) return true;
        return plan.every((item) =>
          !item?.days ||
          (Array.isArray(item.days) && item.days.every((d) => d instanceof Date && !Number.isNaN(d.getTime())))
        );
      },
      message: 'resourcePlan days must be valid dates',
    },
  },

  // Messages
  messages: [{
    senderId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    message: {
      type: String,
      required: true,
      maxlength: 2000
    },
    timestamp: {
      type: Date,
      default: Date.now,
      required: true
    },
    attachments: [{ type: String }]
  }],

  // Reviews
  customerReview: {
    communicationLevel: {
      type: Number,
      min: 1,
      max: 5
    },
    valueOfDelivery: {
      type: Number,
      min: 1,
      max: 5
    },
    qualityOfService: {
      type: Number,
      min: 1,
      max: 5
    },
    comment: {
      type: String,
      maxlength: 1000
    },
    // No defaults here: a default materializes a phantom review on every
    // booking (see utils/bookingActivity.ts). Writers set these explicitly.
    images: {
      type: [String],
      default: undefined
    },
    reviewedAt: {
      type: Date
    },
    reply: {
      comment: {
        type: String,
        maxlength: 1000
      },
      repliedAt: {
        type: Date
      }
    },
    isHidden: {
      type: Boolean
    },
    hiddenBy: {
      type: Schema.Types.ObjectId,
      ref: 'User'
    },
    hiddenAt: {
      type: Date
    },
    unhiddenBy: {
      type: Schema.Types.ObjectId,
      ref: 'User'
    },
    unhiddenAt: {
      type: Date
    }
  },
  professionalReview: {
    rating: {
      type: Number,
      min: 1,
      max: 5
    },
    comment: {
      type: String,
      maxlength: 1000
    },
    reviewedAt: {
      type: Date
    }
  },

  // Cancellation
  cancellation: {
    cancelledBy: {
      type: Schema.Types.ObjectId,
      ref: 'User'
    },
    reason: {
      type: String,
      maxlength: 500
    },
    adminResolutionNote: {
      type: String,
      maxlength: 500
    },
    refundNote: {
      type: String,
      maxlength: 1000
    },
    cancelledAt: {
      type: Date
    },
    refundAmount: {
      type: Number,
      min: 0
    }
  },

  // No-show (drives the No-show KPI)
  noShow: {
    markedAt: { type: Date },
    markedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reason: { type: String, maxlength: 1000 },
    source: { type: String, maxlength: 100 }
  },

  // Professional completion attestation
  completionAttestation: {
    confirmedAt: { type: Date },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    attachments: [{ type: String }],
    notes: { type: String, maxlength: 2000 }
  },

  // Extra costs declared by professional at completion
  extraCosts: [{
    type: {
      type: String,
      enum: ['unit_adjustment', 'condition', 'option', 'other'],
      required: true
    },
    name: { type: String, required: true, maxlength: 200 },
    justification: { type: String, required: true, maxlength: 1000 },
    amount: { type: Number, required: true },
    referenceIndex: { type: Number },
    estimatedUnits: { type: Number },
    actualUnits: { type: Number },
    unitPrice: { type: Number },
    unit: { type: String, maxlength: 50 }
  }],
  extraCostStatus: {
    type: String,
    enum: ['pending', 'confirmed', 'disputed']
  },
  extraCostTotal: { type: Number },

  // Dispute
  dispute: {
    raisedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User'
    },
    reason: {
      type: String,
      maxlength: 200
    },
    description: {
      type: String,
      maxlength: 2000
    },
    raisedAt: {
      type: Date
    },
    resolvedAt: { type: Date },
    refundPending: { type: Boolean },
    refundRequestedAmount: { type: Number },
    resolution: { type: String, maxlength: 2000 },
    resolvedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User'
    },
    adminAdjustedAmount: { type: Number },
    slaDeadline: { type: Date },
    slaBreachNotifiedAt: { type: Date },
    type: {
      type: String,
      enum: ['extra_costs', 'reschedule', 'completion_request', 'warranty_claim', 'warranty_resolve', 'refund_request', 'in_progress'],
    },
    attachments: { type: [String], default: undefined },
    resolutionAttachments: { type: [String], default: undefined },
  },

  // Post-booking data
  postBookingData: [{
    questionId: { type: String, required: true },
    question: { type: String, required: true, maxlength: 500 },
    answer: { type: String, required: true, maxlength: 1000 },
    fieldType: { type: String, maxlength: 50 },
    options: [{ type: String, maxlength: 200 }],
  }],
  postBookingSubmittedAt: { type: Date },
  postBookingSubmittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  postBookingQuestionSnapshot: {
    capturedAt: { type: Date },
    source: { type: String, enum: ['post_booking_submission'] },
    questions: { type: [Schema.Types.Mixed], default: undefined },
  },

  customerBlocks: {
    dates: [{
      date: { type: Date, required: true },
      reason: { type: String, maxlength: 200 }
    }],
    windows: [{
      date: { type: Date, required: true },
      startTime: {
        type: String,
        required: true,
        trim: true,
        match: [TIME_24H_REGEX, "Invalid time format. Expected HH:mm"],
      },
      endTime: {
        type: String,
        required: true,
        trim: true,
        match: [TIME_24H_REGEX, "Invalid time format. Expected HH:mm"],
      },
      reason: { type: String, maxlength: 200 }
    }]
  },

  // Metadata
  bookingNumber: {
    type: String
  },
  calendarReleasePending: { type: Boolean, default: undefined },
  scheduleHoldExpiresAt: { type: Date, default: undefined },
  needsNewStartDate: { type: Boolean, default: undefined },
  offlinePlanning: { type: Boolean, default: undefined },
  refundPreservesPastPlanning: { type: Boolean, default: undefined },
  notes: {
    type: String,
    maxlength: 2000
  },
  professionalCompletedAt: {
    type: Date
  },
  notificationReminders: {
    unfinishedCheckoutLastSentAt: { type: Date },
    unfinishedCheckoutCount: { type: Number, default: 0 },
    rescheduleLastSentAt: { type: Date },
    rescheduleCount: { type: Number, default: 0 },
    refundLastSentAt: { type: Date },
    refundCount: { type: Number, default: 0 },
    completionLastSentAt: { type: Date },
    completionCount: { type: Number, default: 0 },
    completionExtraDueLastSentAt: { type: Date },
    completionExtraDueCount: { type: Number, default: 0 },
    reviewLastSentAt: { type: Date },
    reviewRemindersSent: { type: Number, default: 0 },
    rfqPendingLastSentAt: { type: Date },
    rfqPendingCount: { type: Number, default: 0 },
    notStartedLastSentAt: { type: Date },
    notStartedCount: { type: Number, default: 0 },
  },
}, {
  timestamps: true
});

// Indexes for efficient queries
BookingSchema.index({ customer: 1, status: 1 });
BookingSchema.index({ project: 1, status: 1 });
BookingSchema.index({ project: 1, status: 1, scheduledStartDate: 1 });
BookingSchema.index({ 'intakeSchedule.resources': 1, 'intakeSchedule.startDate': 1 }, { sparse: true });
// Renovation intake start sweep (utils/renovationIntakeStart.ts)
BookingSchema.index(
  { status: 1, 'intakeSchedule.startDate': 1 },
  { partialFilterExpression: { 'intakeSchedule.status': 'accepted' } },
);
BookingSchema.index({ 'preparationSchedule.resources': 1 }, { sparse: true });
BookingSchema.index({ bookingType: 1, status: 1 });
BookingSchema.index({ 'location.coordinates': '2dsphere' }); // Geospatial queries
BookingSchema.index({ createdAt: -1 }); // Sort by creation date
BookingSchema.index({ scheduledStartDate: 1 }); // Upcoming bookings
BookingSchema.index({ scheduledBufferEndDate: 1 });
BookingSchema.index({ assignedTeamMembers: 1 });
// Compound index for schedule engine blocked data queries
BookingSchema.index({ assignedTeamMembers: 1, status: 1, scheduledStartDate: 1 });
BookingSchema.index({ professional: 1, status: 1, scheduledStartDate: 1 });
BookingSchema.index({ professional: 1, status: 1, 'customerReview.communicationLevel': 1 }); // Reviews query
BookingSchema.index({ 'customerReview.isHidden': 1, 'customerReview.hiddenAt': -1 }); // Hidden reviews admin query
BookingSchema.index({ 'payment.status': 1 }); // Payment tracking
BookingSchema.index({ status: 1, rfqDeadline: 1 }); // RFQ deadline check
BookingSchema.index({ status: 1, 'dispute.slaDeadline': 1, 'dispute.slaBreachNotifiedAt': 1 });
BookingSchema.index(
  { quotationNumber: 1 },
  { unique: true, partialFilterExpression: { quotationNumber: { $exists: true, $type: 'string' } } }
); // Quotation lookup
BookingSchema.index({ bookingNumber: 1 }, { unique: true }); // Quick lookup by booking number
BookingSchema.index({ 'warrantyCoverage.endsAt': 1 });
BookingSchema.index({ professional: 1, createdAt: 1 });
BookingSchema.index({ professional: 1, status: 1, createdAt: 1 });
BookingSchema.index({ professional: 1, 'payment.status': 1, createdAt: 1 });
BookingSchema.index({ professional: 1, project: 1, createdAt: 1 });
// KPI dashboard indexes
BookingSchema.index({ createdAt: 1, 'location.city': 1, status: 1 });
BookingSchema.index({ 'dispute.raisedAt': 1 }, { sparse: true });
BookingSchema.index({ 'noShow.markedAt': 1 }, { sparse: true });

// Terminal booking states no longer hold the shared calendar. This covers
// cancellation/completion paths in payment, quotation, webhook and admin code
// in addition to the explicit release calls.
/**
 * Terminal bookings must not hold shared calendar slots. Release failures are
 * recorded as `calendarReleasePending` so the next save of the same booking
 * retries them instead of being swallowed silently (a post-save hook cannot
 * fail the save that already committed).
 */
BookingSchema.post("save", async function (doc) {
  if (!["cancelled", "refunded", "completed"].includes(String(doc.status))) return;
  try {
    const session = typeof (doc as any).$session === "function" ? (doc as any).$session() : undefined;
    if (doc.status === 'cancelled' && doc.payment?.status === 'partially_refunded'
      && doc.refundPreservesPastPlanning
      && doc.resourcePlan?.some((entry) => entry.days?.length > 0)) {
      const { replaceBookingCalendar } = await import('../utils/support/bookingCalendar');
      await replaceBookingCalendar(doc as unknown as IBooking, session || undefined);
    } else {
      await releaseCalendarReservations("booking", doc._id, session || undefined);
    }
    // A cancelled or refunded RFQ also frees its renovation intake slot.
    if (doc.status === "cancelled" || doc.status === "refunded") {
      await releaseCalendarReservations("intake", doc._id, session || undefined);
    }
    if (doc.calendarReleasePending) {
      // In the save's own transaction: an unsessioned write to this document
      // would wait on the transaction's lock until the transaction times out.
      await Booking.updateOne({ _id: doc._id }, { $unset: { calendarReleasePending: 1 } }, session ? { session } : undefined);
      doc.calendarReleasePending = undefined;
    }
  } catch (error) {
    console.error("Failed to release booking calendar reservations; retry queued", error);
    doc.calendarReleasePending = true;
    // With the save's session too: the marker matters only if the terminal
    // status commits, and it commits or rolls back with it.
    const session = typeof (doc as any).$session === "function" ? (doc as any).$session() : undefined;
    await Booking.updateOne(
      { _id: doc._id },
      { $set: { calendarReleasePending: true } },
      session ? { session } : undefined,
    ).catch((updateError) => {
      console.error("Failed to record pending booking calendar release", updateError);
    });
  }
});

// Helper to parse HH:mm to minutes for comparison
const parseTimeToMinutes = (time: string): number => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

const getBookingNumberCandidate = async (): Promise<string> => {
  const year = new Date().getFullYear();
  return getNextSequence(`bookingNumber-${year}`, `BK-${year}`);
};

const getQuotationNumberCandidate = async (): Promise<string> => {
  const year = new Date().getFullYear();
  return getNextSequence(`quotationNumber-${year}`, `QT-${year}`);
};

// Pre-save middleware to generate booking number and validate scheduling fields
BookingSchema.pre('validate', function(next) {
  const dur = this.warrantyCoverage?.duration;
  if (dur) {
    const hasValue = dur.value != null;
    const hasUnit = dur.unit != null;
    if (hasValue !== hasUnit) {
      return next(new Error(
        'warrantyCoverage.duration requires both value and unit when either is set'
      ));
    }
  }
  next();
});

BookingSchema.pre('save', async function(next) {
  // Cross-field validation for scheduling times
  if (this.scheduledStartTime && this.scheduledEndTime) {
    const startMinutes = parseTimeToMinutes(this.scheduledStartTime);
    const endMinutes = parseTimeToMinutes(this.scheduledEndTime);
    if (startMinutes >= endMinutes) {
      return next(new Error('scheduledStartTime must be before scheduledEndTime'));
    }
  }

  // Cross-field validation for buffer dates
  // Allow equal dates (represents 0 buffer duration when no buffer is configured)
  if (this.scheduledBufferStartDate && this.scheduledBufferEndDate) {
    if (this.scheduledBufferStartDate > this.scheduledBufferEndDate) {
      return next(new Error('scheduledBufferStartDate must be at or before scheduledBufferEndDate'));
    }
  }

  // Buffer alignment validation with execution dates
  // Buffer should start at or after execution end
  if (this.scheduledBufferStartDate && this.scheduledExecutionEndDate) {
    if (this.scheduledBufferStartDate < this.scheduledExecutionEndDate) {
      return next(new Error('scheduledBufferStartDate must be at or after scheduledExecutionEndDate'));
    }
  }

  // Execution end should be at or before buffer end (if both exist)
  if (this.scheduledExecutionEndDate && this.scheduledBufferEndDate) {
    if (this.scheduledExecutionEndDate > this.scheduledBufferEndDate) {
      return next(new Error('scheduledExecutionEndDate must be at or before scheduledBufferEndDate'));
    }
  }

  // Scheduled start date should be before execution end date
  if (this.scheduledStartDate && this.scheduledExecutionEndDate) {
    if (this.scheduledStartDate >= this.scheduledExecutionEndDate) {
      return next(new Error('scheduledStartDate must be before scheduledExecutionEndDate'));
    }
  }

  // Validate customerBlocks time windows
  if (this.customerBlocks?.windows) {
    for (const window of this.customerBlocks.windows) {
      if (window.startTime && window.endTime) {
        const startMinutes = parseTimeToMinutes(window.startTime);
        const endMinutes = parseTimeToMinutes(window.endTime);
        if (startMinutes >= endMinutes) {
          return next(new Error('customerBlocks window startTime must be before endTime'));
        }
      }
    }
  }

  if (this.isNew && !this.bookingNumber) {
    this.bookingNumber = await getBookingNumberCandidate();
  }

  if (!this.quotationNumber && this.quoteVersions && this.quoteVersions.length > 0) {
    this.quotationNumber = await getQuotationNumberCandidate();
  }

  // Initialize status history if empty
  if (this.isNew && this.statusHistory.length === 0) {
    this.statusHistory.push({
      status: this.status,
      timestamp: new Date(),
      note: 'Booking created'
    });
  }

  next();
});

// Method to update status with history tracking
BookingSchema.methods.updateStatus = function(
  newStatus: BookingStatus,
  updatedBy?: Types.ObjectId,
  note?: string
) {
  this.status = newStatus;
  this.statusHistory.push({
    status: newStatus,
    timestamp: new Date(),
    updatedBy,
    note
  });
  return this.save();
};

// ── Append-only status archive (utils/bookingEvents/archive.ts) ─────────────
// Every status transition is archived with its executioner and context,
// whichever code path appended to statusHistory (save or atomic $push).
BookingSchema.post('init', function (doc: any) {
  doc.$locals.archivedStatusLength = Array.isArray(doc.statusHistory) ? doc.statusHistory.length : 0;
  doc.$locals.archivedStatus = doc.status ?? null;
});

BookingSchema.pre('save', function () {
  const doc: any = this;
  const history: any[] = Array.isArray(doc.statusHistory) ? doc.statusHistory : [];
  const start = doc.isNew ? 0 : Number(doc.$locals.archivedStatusLength ?? history.length);
  if (history.length <= start) return;
  const entries = history.slice(start);
  // Copy BEFORE stamping: the archive records whether the writer named the
  // actor (actorFromEntry) or it came from the authenticated request.
  doc.$locals.pendingStatusArchive = {
    entries: entries.map((entry: any) => ({
      status: entry.status,
      timestamp: entry.timestamp,
      updatedBy: entry.updatedBy,
      note: entry.note,
    })),
    previous: doc.isNew ? null : doc.$locals.archivedStatus ?? null,
  };
  stampEntryActors(entries);
});

BookingSchema.post('save', async function (doc: any) {
  const pending = doc.$locals?.pendingStatusArchive;
  doc.$locals.archivedStatusLength = Array.isArray(doc.statusHistory) ? doc.statusHistory.length : 0;
  doc.$locals.archivedStatus = doc.status ?? null;
  if (!pending) return;
  doc.$locals.pendingStatusArchive = undefined;
  await archiveStatusEntries(doc, pending.entries, pending.previous, doc.$session?.() ?? null);
});

BookingSchema.pre(['findOneAndUpdate', 'updateOne'], function () {
  const query: any = this;
  const entries = pushedStatusEntries(query.getUpdate());
  if (entries.length === 0) return;
  query._pendingStatusArchive = entries.map((entry: any) => ({ ...entry }));
  stampEntryActors(entries);
});

BookingSchema.post(['findOneAndUpdate', 'updateOne'], async function (result: any) {
  const query: any = this;
  const entries = query._pendingStatusArchive;
  if (!entries) return;
  query._pendingStatusArchive = undefined;
  try {
    if (!result) return;
    if (typeof result.modifiedCount === 'number' && result.modifiedCount === 0) return;
    const filterId = query.getFilter?.()?._id;
    const id = result?._id ?? (filterId && typeof filterId !== 'object' ? filterId : filterId?.toHexString ? filterId : undefined);
    if (!id) return;
    const session = query.getOptions?.()?.session ?? null;
    const booking: any = await query.model
      .findById(id)
      .select('customer professional status statusHistory dispute cancellation rescheduleRequest completionAttestation customerRejectionReason')
      .session(session)
      .lean();
    if (!booking) return;
    const history: any[] = Array.isArray(booking.statusHistory) ? booking.statusHistory : [];
    const previous = history.length > entries.length ? history[history.length - entries.length - 1]?.status ?? null : null;
    await archiveStatusEntries(booking, entries, previous, session);
  } catch (err) {
    console.error('[bookingEvents] archive after update failed:', err);
  }
});

const Booking = model<IBooking>('Booking', BookingSchema);

export default Booking;
