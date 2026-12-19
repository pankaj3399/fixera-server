import { quotationForViewer } from '../../utils/quotationVisibility';
import { canViewBooking } from '../Booking/details';
import { resolveBookingViewerRole } from '../../utils/invoiceVisibility';
import { resolveBookingAdminAccess } from '../../utils/bookingDetails/adminAccess';
/**
 * Quotation Handlers
 * Handles RFQ response, quotation wizard submission, editing, customer response,
 * direct quotation creation, and version history.
 */

import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { noLiveRefundLease } from '../../utils/refundLease';
import Booking, { IQuoteVersion, IQuotationMilestone, IBookingMilestone } from '../../models/booking';
import User from '../../models/user';
import Conversation from '../../models/conversation';
import ChatMessage from '../../models/chatMessage';
import PlatformSettings from '../../models/platformSettings';
import Project from '../../models/project';
import { addWorkingDays } from '../../utils/workingDays';
import { getNextSequence } from '../../utils/counterSequence';
import { createPaymentIntent } from '../Stripe/payment';
import { firstVatCountry, getQuotationTierRateOptionsFromConfig, parseFlexibleNumber, parseVatCountryCode, resolveVatDecisionFromConfig, describeCustomerVatDetermination, vatRateRejectionMessage } from '../../utils/vatManagement';
import { notify } from '../../utils/notifications/notify';
import { getProfessionalDisplayName } from '../../utils/displayName';
import { params } from '../../utils/requestParams';
import { bookingForRequest, sanitizeMilestoneForViewer, sanitizeMilestonesForViewer } from '../../utils/invoiceVisibility';
import { buildQuoteCustomerTotalsWithDiscounts, quoteServiceLocationSnapshot } from '../../utils/bookingDetails/quoteTotals';
import { completeQuoteFirstPossibleStart, computeQuoteFirstPossibleStartBounded } from '../../utils/bookingDetails/quoteFirstStart';
import { waitUntil } from '@vercel/functions';
import { captureBookingSnapshotIfMissing, loadVatQuestionDefinitions } from '../../utils/bookingDetails/capture';
import { withAnonymizationWriteFence } from '../../utils/support/accountGuard';
import { releaseIntakeCalendar } from '../../utils/support/bookingCalendar';
import { intakeQuotationBlock, isIntakeLive } from '../../utils/renovationPlanning';
import { UserFacingError } from '../../utils/appErrors';
import { isOfflineRenovationPlanning } from '../../utils/renovationPlanning';
import { QUOTE_START_DATE_PASSED_MESSAGE, buildOfflineQuoteSchedule, quoteExecutionStartDate } from '../../utils/offlineQuoteSchedule';
import {
  isAnonymizedAccount,
  maskAnonymizedUser,
} from '../../utils/accountAnonymity';

const getSafeCommissionPercent = async (): Promise<number> => {
  try {
    const platformSettings = await PlatformSettings.getCurrentConfig();
    return platformSettings?.commissionPercent || 0;
  } catch (error) {
    console.error('Failed to load platform settings for quotation commission:', error);
    return 0;
  }
};

const getVatAnswersFromBooking = (booking: any): Record<string, unknown> => {
  const stored = booking.vatDecision?.answers;
  if (Array.isArray(stored)) {
    return stored.reduce((acc: Record<string, unknown>, entry: { fieldName?: string; value?: unknown }) => {
      if (entry?.fieldName) acc[entry.fieldName] = entry.value;
      return acc;
    }, {});
  }
  return {};
};

const getProfessionalAnswersFromProject = (project: any): Record<string, unknown> =>
  (project?.vatProfessionalAnswers || []).reduce((acc: Record<string, unknown>, entry: { fieldName?: string; value?: unknown }) => {
    if (entry?.fieldName) acc[entry.fieldName] = entry.value;
    return acc;
  }, {});

/**
 * Booking address for quotations (flowchart SSOT needs the service/property
 * address to determine VAT country). The professional may correct the service
 * location at quote time; it updates booking.location before VAT validation.
 * Returns an error message when invalid, null when applied or absent.
 */
const applyQuotationServiceLocation = (booking: any, serviceLocation: any): string | null => {
  if (serviceLocation == null) return null;
  if (typeof serviceLocation !== "object") return "Service location must be an object.";
  const country = parseVatCountryCode(serviceLocation.country);
  if (!country) return "A valid ISO service country is required for the booking address.";
  const coords = Array.isArray(serviceLocation.coordinates)
    ? serviceLocation.coordinates.map(Number)
    : [];
  const hasCoords =
    coords.length === 2 &&
    Number.isFinite(coords[0]) &&
    Number.isFinite(coords[1]) &&
    coords[0] >= -180 && coords[0] <= 180 &&
    coords[1] >= -90 && coords[1] <= 90;
  const address = typeof serviceLocation.address === "string" ? serviceLocation.address.trim().slice(0, 500) : undefined;
  const city = typeof serviceLocation.city === "string" ? serviceLocation.city.trim().slice(0, 200) : undefined;
  const postalCode = typeof serviceLocation.postalCode === "string" ? serviceLocation.postalCode.trim().slice(0, 50) : undefined;
  if ((address || city || postalCode) && !hasCoords && !booking.location?.coordinates) {
    return "A service address must include valid coordinates; please select the address from the map suggestions.";
  }
  booking.location = {
    type: "Point",
    coordinates: hasCoords ? coords : (booking.location?.coordinates || [0, 0]),
    ...(address ?? booking.location?.address ? { address: address ?? booking.location?.address } : {}),
    ...(city ?? booking.location?.city ? { city: city ?? booking.location?.city } : {}),
    country,
    ...(postalCode ?? booking.location?.postalCode ? { postalCode: postalCode ?? booking.location?.postalCode } : {}),
  };
  return null;
};

const getAllowedVatOptionsForBooking = async (booking: any, serviceCountryOverride?: string) => {
  const customer = booking.customer as any;
  const project = booking.project as any;
  const projectService = Array.isArray(project?.services) && project.services.length > 0
    ? project.services[0]
    : null;
  const country = serviceCountryOverride
    || booking.vatDecision?.country
    || booking.location?.country
    || customer?.companyAddress?.country
    || customer?.location?.country
    || project?.distance?.countryCode
    || '';

  // Quotation tier-only: professional chooses Standard/Reduced, country via
  // flowchart SSOT, eligibility ignored. No custom % when country is known.
  return getQuotationTierRateOptionsFromConfig({
    serviceConfigurationId: project?.serviceConfigurationId?.toString(),
    category: projectService?.category || project?.category,
    service: projectService?.service || project?.service,
    areaOfWork: projectService?.areaOfWork || project?.areaOfWork,
    country,
    bookingCountry: serviceCountryOverride || booking.location?.country || customer?.location?.country,
    businessCountry: firstVatCountry(customer?.companyAddress?.country, customer?.location?.country),
    customerType: customer?.customerType || 'individual',
    vatNumber: customer?.vatNumber,
    isVatVerified: customer?.isVatVerified,
    professionalAnswers: getProfessionalAnswersFromProject(project),
    propertyNature: booking.vatDecision?.propertyNature,
  });
};

export const validatePricingLinesAgainstAllowedVat = async (booking: any, lines: Array<{ vatRate: number; vatLabel?: string }>) => {
  const options = await getAllowedVatOptionsForBooking(booking);
  const allowedRates = new Set(options.map(option => Number(option.rate)));
  const bookingCountry = booking.vatDecision?.country || booking.location?.country;
  // Professionals never get free custom %. If the VAT country cannot be
  // resolved, require sufficient booking address data instead. Manual
  // overrides remain admin-only via the manual-invoice artifact route.
  if (!parseVatCountryCode(bookingCountry)) {
    return {
      valid: false,
      message: "Booking address is required to determine VAT. Please provide the service location country before submitting the quotation.",
    };
  }
  const invalidLine = lines.find(line => !allowedRates.has(Number(line.vatRate)));
  if (invalidLine) {
    return { valid: false, message: vatRateRejectionMessage(options, invalidLine.vatRate) };
  }
  return { valid: true };
};

const canonicalizePricingLineVat = async (
  booking: any,
  lines: Array<{ vatRate: number; vatLabel?: string; description: string; price: number; vatCountry?: string }>,
) => {
  const options = await getAllowedVatOptionsForBooking(booking);
  const country = options.find((option) => option.country)?.country || parseVatCountryCode(booking.location?.country);
  return lines.map((line) => {
    const matchingOption = options.find((option) => Number(option.rate) === Number(line.vatRate));
    return {
      ...line,
      ...(country ? { vatCountry: country } : {}),
      ...(matchingOption?.label ? { vatLabel: matchingOption.label } : {}),
    };
  });
};

/** Persist the professional's selected quotation tier as the booking VAT decision.
 * RFQ bookings often have no customer-checkout VAT decision yet, but the
 * booking schema requires one once a quote is saved. The country and rate come
 * from the same allowed option list used by validation, so the invoice layer
 * cannot silently fall back to the old 21% default.
 */
export const syncQuotationVatDecision = async (
  booking: any,
  lines: Array<{ vatRate: number }>,
) => {
  const selectedRate = Number(lines[0]?.vatRate);
  const options = await getAllowedVatOptionsForBooking(booking);
  const selected = options.find((option) => Number(option.rate) === selectedRate);
  if (!selected || lines.some(line => !options.some(option => Number(option.rate) === Number(line.vatRate)))) {
    throw new Error(`VAT rate ${selectedRate}% is not available for this booking`);
  }

  const customer = booking.customer as any;
  const project = booking.project as any;
  const projectService = Array.isArray(project?.services) && project.services.length > 0
    ? project.services[0]
    : undefined;
  const base = await resolveVatDecisionFromConfig({
    serviceConfigurationId: project?.serviceConfigurationId?.toString(),
    category: projectService?.category || project?.category,
    service: projectService?.service || project?.service,
    areaOfWork: projectService?.areaOfWork || project?.areaOfWork,
    country: booking.location?.country,
    bookingCountry: booking.location?.country,
    businessCountry: firstVatCountry(customer?.companyAddress?.country, customer?.location?.country),
    customerType: customer?.customerType || 'individual',
    vatNumber: customer?.vatNumber,
    isVatVerified: customer?.isVatVerified,
    professionalAnswers: getProfessionalAnswersFromProject(project),
    propertyNature: booking.vatDecision?.propertyNature,
  });
  // The recorded decision is per-line-aware: a single rate is only recorded
  // as the quotation-wide determination when every line uses it (reverse
  // charge always does, enforced by validation). Mixed lines keep the base
  // service-configuration determination so no single line's rate is rendered
  // as the quotation-wide rate.
  const uniform = lines.length > 0 && lines.every((line) => Number(line.vatRate) === selectedRate);
  const action = !uniform
    ? base.action === 'rfq' ? 'standard_rate' : base.action
    : selected.reverseCharge || selected.source === 'standard' ? 'standard_rate' : 'reduced_rate';
  booking.vatDecision = {
    ...base,
    action,
    country: selected.country || base.country,
    appliedRate: uniform ? selected.rate : base.action === 'rfq' ? base.standardRate : base.appliedRate,
    reverseCharge: uniform ? selected.reverseCharge : base.reverseCharge,
    vatLabel: uniform ? selected.label : base.vatLabel,
    explanation: !uniform
      ? `${base.explanation} Mixed per-line VAT rates applied by the professional.`
      : selected.reverseCharge
        ? selected.label
        : selected.source === 'reduced'
          ? `${selected.label} selected by the professional for this quotation, overriding the service configuration.`
          : `${selected.label} selected by the professional for this quotation.`,
  };
};

const applyAllowedVatRateToLegacyPricingLines = async (
  booking: any,
  normalizedPricing: { lines?: Array<{ vatRate: number; vatLabel?: string; description: string; price: number; vatCountry?: string }>; totalAmount?: number; error?: string }
) => {
  if (!normalizedPricing.lines?.length || normalizedPricing.error) {
    return normalizedPricing;
  }

  const usesLegacyFallback = normalizedPricing.lines.every(
    (line) => line.vatLabel === 'VAT selected at checkout' && Number(line.vatRate) === 0
  );
  if (!usesLegacyFallback) {
    return normalizedPricing;
  }

  const options = await getAllowedVatOptionsForBooking(booking);
  const fallbackRate = options.find((option) => option.source === 'standard')?.rate ?? options[0]?.rate;
  if (fallbackRate == null) {
    return normalizedPricing;
  }

  return {
    ...normalizedPricing,
    lines: normalizedPricing.lines.map((line) => ({
      ...line,
      vatRate: fallbackRate,
    })),
  };
};

/**
 * The parameters that determined a quotation's VAT (customer type, Article 47
 * class, VAT address type, VAT country, reverse charge). Shown to the
 * professional while quoting and stored on every quotation version so the
 * quotation page shows them too (FT3-18b). Expects the booking populated with
 * customer and project as in the quotation handlers.
 */
export const resolveQuotationVatDetermination = async (
  booking: any,
  serviceCountry?: string,
  optionCountry?: string,
) => {
  const customer = booking.customer as any;
  const project = booking.project as any;
  const fallbackCountry = booking.vatDecision?.country
    || booking.location?.country
    || customer?.location?.country
    || project?.distance?.countryCode
    || '';
  const projectServiceForDetermination = Array.isArray(project?.services) && project.services.length > 0
    ? project.services[0]
    : null;
  const determinationDecision = await resolveVatDecisionFromConfig({
    serviceConfigurationId: project?.serviceConfigurationId?.toString(),
    category: projectServiceForDetermination?.category || project?.category,
    service: projectServiceForDetermination?.service || project?.service,
    areaOfWork: projectServiceForDetermination?.areaOfWork || project?.areaOfWork,
    country: serviceCountry || fallbackCountry,
    bookingCountry: serviceCountry || booking.location?.country || customer?.location?.country,
    businessCountry: firstVatCountry(customer?.companyAddress?.country, customer?.location?.country),
    customerType: customer?.customerType || 'individual',
    vatNumber: customer?.vatNumber,
    isVatVerified: customer?.isVatVerified,
    professionalAnswers: getProfessionalAnswersFromProject(project),
    propertyNature: booking.vatDecision?.propertyNature,
  });
  return describeCustomerVatDetermination({
    customerType: customer?.customerType || 'individual',
    propertyNature: determinationDecision.propertyNature,
    exemptFromBelgianReverseCharge: determinationDecision.exemptFromBelgianReverseCharge,
    bookingCountry: serviceCountry || booking.location?.country || customer?.location?.country,
    // Company address only (no generic location fallback): the business
    // label requires a real company address behind the country.
    customerBusinessCountry: customer?.companyAddress?.country,
    hasCompanyAddress: Boolean(parseVatCountryCode(customer?.companyAddress?.country)),
    vatCountry: determinationDecision.country || optionCountry || fallbackCountry,
    reverseCharge: determinationDecision.reverseCharge,
  });
};

export const getQuotationVatRateOptions = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid booking ID' } });
    }

    const booking = await Booking.findById(bookingId)
      .populate('customer', 'customerType location vatNumber isVatVerified businessName companyAddress isAnonymized deletedAt')
      .populate('professional', '_id')
      .populate('project', 'serviceConfigurationId category service areaOfWork distance vatProfessionalAnswers');

    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    const professionalId = (booking.professional as any)?._id || booking.professional;
    if (professionalId?.toString() !== userId) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only the assigned professional can view VAT options' } });
    }

    const customer = booking.customer as any;
    const project = booking.project as any;
    const fallbackCountry = booking.vatDecision?.country
      || booking.location?.country
      || customer?.location?.country
      || project?.distance?.countryCode
      || '';

    const serviceCountry = parseVatCountryCode((req.query as any)?.serviceCountry);
    const options = await getAllowedVatOptionsForBooking(booking, serviceCountry || undefined);
    const country = options.find((option) => option.country)?.country || options[0]?.country || fallbackCountry;

    // Parameters that determined the VAT, so the professional can see why a
    // rate (or reverse charge) applies. Resolved with the same inputs as the
    // allowed options above, so the two can never disagree.
    const vatDetermination = await resolveQuotationVatDetermination(booking, serviceCountry || undefined, country);

    return res.json({
      success: true,
      data: {
        country,
        customerType: customer?.customerType || 'individual',
        options,
        vatDetermination,
      },
    });
  } catch (error: any) {
    console.error('Error loading quotation VAT rate options:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to load VAT options' } });
  }
};

const normalizePricingLines = (
  pricingLines: unknown,
  fallbackAmount: unknown,
  fallbackDescription: unknown,
  fallbackCountry?: string,
) => {
  if (Array.isArray(pricingLines) && pricingLines.length > 0) {
    const lines = pricingLines.map((line: any) => ({
      description: String(line?.description || '').trim(),
      price: parseFlexibleNumber(line?.price),
      vatRate: parseFlexibleNumber(line?.vatRate),
      vatCountry: line?.vatCountry ? String(line.vatCountry).trim().toUpperCase() : fallbackCountry,
      vatLabel: line?.vatLabel ? String(line.vatLabel).trim() : undefined,
    }));

    const invalidLine = lines.find(line =>
      !line.description ||
      !Number.isFinite(line.price) ||
      line.price < 0 ||
      !Number.isFinite(line.vatRate) ||
      line.vatRate < 0 ||
      line.vatRate > 100
    );

    if (invalidLine) {
      return { error: 'Each pricing line needs a description, non-negative price, and VAT rate between 0 and 100.' };
    }

    const totalAmount = Math.round(lines.reduce((sum, line) => sum + line.price, 0) * 100) / 100;
    return { lines, totalAmount };
  }

  const amount = Number(fallbackAmount);
  return {
    lines: Number.isFinite(amount) && amount > 0
      ? [{
          description: String(fallbackDescription || 'Service').slice(0, 500),
          price: amount,
          vatRate: 0,
          vatCountry: fallbackCountry,
          vatLabel: 'VAT selected at checkout',
        }]
      : [],
    totalAmount: amount,
  };
};

const formatQuotationValidDate = (validUntil: string): string => {
  const raw = String(validUntil || '').trim();
  const directDateMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (directDateMatch) {
    return directDateMatch[1];
  }

  const validDate = new Date(raw);
  if (isNaN(validDate.getTime())) {
    return raw;
  }

  const year = validDate.getFullYear();
  const month = String(validDate.getMonth() + 1).padStart(2, '0');
  const day = String(validDate.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const sendQuotationChatMessage = async (
  booking: any,
  version: number,
  scope: string,
  totalAmount: number,
  currency: string,
  validUntil: string,
  isUpdate: boolean,
) => {
  try {
    const professionalId = booking.professional?._id || booking.professional;
    const customerId = booking.customer?._id || booking.customer;

    const conversation = await Conversation.findOne({
      professionalId: new mongoose.Types.ObjectId(professionalId.toString()),
      customerId: new mongoose.Types.ObjectId(customerId.toString()),
      status: 'active',
    });

    if (!conversation) return;

    const label = isUpdate ? 'Updated Quotation' : 'New Quotation';
    const validDateStr = formatQuotationValidDate(validUntil);
    const text = `${label}: ${booking.quotationNumber || ''} (v${version})\n\nScope: ${scope}\nAmount: ${currency} ${totalAmount.toFixed(2)}\nValid until: ${validDateStr}\n\nView and respond to this quotation in your bookings dashboard.`;

    await ChatMessage.create({
      conversationId: conversation._id,
      senderId: new mongoose.Types.ObjectId(professionalId.toString()),
      senderRole: 'professional',
      messageType: 'quotation_notification',
      text,
      quotationMeta: {
        bookingId: booking._id.toString(),
        quotationNumber: booking.quotationNumber || '',
        version,
        scope,
        totalAmount,
        currency,
        validUntil: validDateStr,
        status: 'quoted',
      },
    });

    conversation.lastMessageAt = new Date();
    await conversation.save();
  } catch (e) {
    console.error('Failed to send quotation chat message:', e);
  }
};

const getNextQuotationNumber = async (): Promise<string> => {
  const year = new Date().getFullYear();
  return getNextSequence(`quotationNumber-${year}`, `QT-${year}`);
};

const resolveLinkedSubprojectIndex = (
  linkedProject: any,
  requestedIndex: unknown
): number | undefined => {
  const subprojects = Array.isArray(linkedProject?.subprojects)
    ? linkedProject.subprojects
    : [];

  const parsedRequestedIndex =
    typeof requestedIndex === 'number'
      ? requestedIndex
      : typeof requestedIndex === 'string'
      ? Number.parseInt(requestedIndex, 10)
      : Number.NaN;

  if (
    Number.isInteger(parsedRequestedIndex) &&
    parsedRequestedIndex >= 0 &&
    parsedRequestedIndex < subprojects.length
  ) {
    return parsedRequestedIndex;
  }

  if (subprojects.length === 1) {
    return 0;
  }

  const rfqIndexes = subprojects.reduce((indexes: number[], subproject: any, index: number) => {
    if (subproject?.pricing?.type === 'rfq') {
      indexes.push(index);
    }
    return indexes;
  }, []);

  if (rfqIndexes.length === 1) {
    return rfqIndexes[0];
  }

  return undefined;
};

/**
 * Incomplete checkoutSnapshot docs (e.g. only currency) fail Mongoose nested
 * required validators on any later save. Drop them so RFQ accept/reject can proceed.
 */
const sanitizeIncompleteCheckoutSnapshot = (booking: any) => {
  const snapshot = booking?.checkoutSnapshot;
  if (!snapshot) return;

  const hasRequiredTotals =
    typeof snapshot.pricingType === 'string' &&
    Number.isFinite(Number(snapshot.unitAmount)) &&
    Number.isFinite(Number(snapshot.quantity)) &&
    Number.isFinite(Number(snapshot.baseSubtotal)) &&
    Number.isFinite(Number(snapshot.extraOptionsTotal)) &&
    Number.isFinite(Number(snapshot.totalAmount)) &&
    typeof snapshot.currency === 'string' &&
    snapshot.currency.length > 0;

  if (!hasRequiredTotals) {
    booking.checkoutSnapshot = undefined;
    if (typeof booking.markModified === 'function') {
      booking.markModified('checkoutSnapshot');
    }
  }
};

/**
 * Professional accept/reject RFQ
 * Accept sets rfqDeadline = addWorkingDays(now, 4), status → rfq_accepted
 */
export const respondToRFQ = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);
    const { action, rejectionReason } = req.body;
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    if (!action || !['accepted', 'rejected'].includes(action)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_ACTION', message: "Action must be 'accepted' or 'rejected'" } });
    }

    const booking = await Booking.findById(bookingId)
      .populate('customer', 'name email customerType location vatNumber isVatVerified businessName companyAddress isAnonymized deletedAt')
      .populate('professional', 'name username email businessInfo isAnonymized deletedAt')
      .populate('project', 'serviceConfigurationId category service areaOfWork distance vatProfessionalAnswers');

    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    // Verify professional
    if (booking.professional?._id?.toString() !== userId) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only the assigned professional can respond to this RFQ' } });
    }

    if (booking.status !== 'rfq') {
      return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'RFQ can only be responded to when status is rfq' } });
    }

    const now = new Date();
    const customer = booking.customer as any;
    const professional = booking.professional as any;

    const professionalObjectId = new mongoose.Types.ObjectId(userId);
    const hasLiveIntake = isIntakeLive(booking);

    if (action === 'accepted') {
      // Renovation (Notion 1c): the quotation request follows the intake.
      const intakeBlock = intakeQuotationBlock(booking, now);
      if (intakeBlock === 'intake_pending') {
        return res.status(409).json({ success: false, error: { code: 'INTAKE_PENDING', message: 'Respond to the intake request first: accept the intake meeting, or decline it and go straight to a quotation.' } });
      }
      if (intakeBlock === 'intake_not_started') {
        return res.status(409).json({ success: false, error: { code: 'INTAKE_NOT_STARTED', message: 'You can accept the quotation request once the intake meeting has started.' } });
      }
      const rfqDeadline = addWorkingDays(now, 4);
      // Conditional update keeps a duplicate/overlapping RFQ response from
      // appending a second history entry or overwriting a later status.
      const updatedBooking = await withAnonymizationWriteFence([userId], async (session) => Booking.findOneAndUpdate(
        {
          _id: booking._id,
          status: 'rfq',
          // The intake must still be cancelled or started at write time.
          ...(hasLiveIntake ? { 'intakeSchedule.status': 'accepted', 'intakeSchedule.startDate': { $lte: now } } : {}),
        },
        {
          $set: {
            rfqResponse: { action: 'accepted', respondedAt: now, respondedBy: professionalObjectId },
            rfqDeadline,
            status: 'rfq_accepted',
          },
          $push: {
            statusHistory: {
              status: 'rfq_accepted',
              timestamp: now,
              updatedBy: professionalObjectId,
              note: 'Professional accepted the RFQ',
            },
          },
        },
        { new: true, ...(session ? { session } : {}) },
      ));
      if (!updatedBooking) {
        return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'RFQ can only be responded to when status is rfq' } });
      }

      try {
        const customerId = customer._id?.toString?.() || customer.id;
        if (customerId) {
          await notify({
            userId: customerId,
            actorId: userId,
            eventKey: 'customer.rfq_accepted',
            entityType: 'booking',
            entityId: String(booking._id),
            context: {
              bookingId: String(booking._id),
              professionalName: getProfessionalDisplayName(professional),
            },
          });
        }
      } catch (e) {
        console.error('Failed to notify RFQ accepted:', e);
      }

      return res.json({
        success: true,
        data: {
          message: 'RFQ accepted. You have 4 working days to submit a quotation.',
          booking: bookingForRequest(updatedBooking, (req as any).user),
          rfqDeadline: updatedBooking.rfqDeadline,
        }
      });
    }

    // Rejected
    if (!rejectionReason) {
      return res.status(400).json({ success: false, error: { code: 'REASON_REQUIRED', message: 'Rejection reason is required' } });
    }

    const rejectedBooking = await withAnonymizationWriteFence([userId], async (session) => Booking.findOneAndUpdate(
      { _id: booking._id, status: 'rfq' },
      {
        $set: {
          rfqResponse: {
            action: 'rejected',
            respondedAt: now,
            respondedBy: professionalObjectId,
            rejectionReason,
          },
          status: 'cancelled',
          // Renovation: rejecting cancels the intake for the whole intake team.
          ...(hasLiveIntake ? {
            'intakeSchedule.status': 'cancelled',
            'intakeSchedule.cancelledAt': now,
            'intakeSchedule.cancelledBy': professionalObjectId,
            'intakeSchedule.cancellationKind': 'rejected',
          } : {}),
        },
        $push: {
          statusHistory: {
            status: 'cancelled',
            timestamp: now,
            updatedBy: professionalObjectId,
            note: `Professional rejected the RFQ: ${rejectionReason}`,
          },
        },
      },
      { new: true, ...(session ? { session } : {}) },
    ));
    if (!rejectedBooking) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'RFQ can only be responded to when status is rfq' } });
    }
    // The rejected RFQ frees its renovation intake slot (a failure here is
    // harmless: the next writer on those keys prunes released intakes).
    await releaseIntakeCalendar(booking._id).catch((releaseError) => {
      console.error('Failed to release the rejected RFQ intake:', releaseError?.name || typeof releaseError);
    });

    try {
      const customerId = customer._id?.toString?.() || customer.id;
      if (customerId) {
        await notify({
          userId: customerId,
          actorId: userId,
          eventKey: 'customer.rfq_rejected',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            professionalName: getProfessionalDisplayName(professional),
            reason: rejectionReason,
          },
        });
      }
    } catch (e) {
      console.error('Failed to notify RFQ rejected:', e);
    }

    return res.json({
      success: true,
      data: { message: 'RFQ rejected', booking: bookingForRequest(rejectedBooking, (req as any).user) }
    });
  } catch (error: any) {
    if (error instanceof UserFacingError) {
      return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    }
    console.error('Error responding to RFQ:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Professional submits quotation via wizard
 * Pushes new IQuoteVersion, status → quoted
 */
/**
 * When the work can start. Renovation with offline planning (Notion
 * "Renovation RFQ" 2b): Fixtract cannot see the professional's availability,
 * so the professional sets the execution start date (in the future) instead
 * of a preparation time; it also is the quotation's first possible start.
 * Otherwise the preparation time, required on submit.
 */
const resolveQuoteTiming = async (
  booking: any,
  body: any,
  { requirePreparation }: { requirePreparation: boolean },
): Promise<
  | { error: string }
  | { error?: undefined; preparationDuration?: any; executionStartDate?: string; firstPossibleStart?: Date }
> => {
  if (!isOfflineRenovationPlanning(booking.project)) {
    const preparationDuration = body?.preparationDuration;
    if (requirePreparation && (!preparationDuration?.value || !preparationDuration?.unit)) {
      return { error: 'Preparation duration is required' };
    }
    return { preparationDuration };
  }
  const executionStartDate = quoteExecutionStartDate({ executionStartDate: body?.executionStartDate });
  if (!executionStartDate) return { error: 'Execution start date is required' };
  const schedule = await buildOfflineQuoteSchedule(booking, {
    executionStartDate,
    executionDuration: body?.executionDuration,
    bufferDuration: body?.bufferDuration,
  });
  if (!schedule.ok) return { error: 'Execution start date must be a valid future date' };
  return { executionStartDate, firstPossibleStart: schedule.fields.scheduledStartDate };
};

export const submitQuotation = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const {
      scope,
      warrantyDuration,
      materialsIncluded,
      materials,
      description,
      totalAmount,
      pricingLines,
      currency,
      milestones,
      executionDuration,
      bufferDuration,
      validUntil,
      changeNote,
    } = req.body;

    // Validation
    if (!scope || scope.length < 10 || scope.length > 100) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Scope must be between 10 and 100 characters' } });
    }
    if (!description) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Description is required' } });
    }
    const normalizedPricing = normalizePricingLines(pricingLines, totalAmount, description);
    if (normalizedPricing.error) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: normalizedPricing.error } });
    }
    const normalizedTotalAmount = normalizedPricing.totalAmount || 0;

    if (!normalizedTotalAmount || normalizedTotalAmount <= 0) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Total amount must be greater than 0' } });
    }
    if (!warrantyDuration?.value || !warrantyDuration?.unit) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Warranty duration is required' } });
    }
    if (typeof materialsIncluded !== 'boolean') {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Please specify whether materials are included' } });
    }
    if (!executionDuration?.value || !executionDuration?.unit) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Execution duration is required' } });
    }
    if (!validUntil) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Validity date is required' } });
    }

    // Validate milestones sum if provided
    if (milestones && milestones.length > 0) {
      const milestoneSum = milestones.reduce((sum: number, m: any) => sum + (m.amount || 0), 0);
      if (Math.abs(milestoneSum - normalizedTotalAmount) > 0.01) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Sum of milestone amounts must equal total amount' } });
      }
    }

    const booking = await Booking.findById(bookingId)
      .populate('customer', 'name email customerType location vatNumber isVatVerified businessName companyAddress isAnonymized deletedAt')
      .populate('professional', 'name username email businessInfo isAnonymized deletedAt')
      .populate('project', 'serviceConfigurationId category service areaOfWork distance vatProfessionalAnswers renovationPlanning');

    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    if (booking.professional?._id?.toString() !== userId) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only the assigned professional can submit a quotation' } });
    }

    if (!['rfq_accepted', 'draft_quote'].includes(booking.status)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'Quotation can only be submitted when status is rfq_accepted or draft_quote' } });
    }

    const timing = await resolveQuoteTiming(booking, req.body, { requirePreparation: true });
    if (timing.error !== undefined) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: timing.error } });
    }
    const { preparationDuration, executionStartDate } = timing;

    sanitizeIncompleteCheckoutSnapshot(booking);

    const locationError = applyQuotationServiceLocation(booking, (req.body as any)?.serviceLocation);
    if (locationError) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: locationError } });
    }

    const pricingWithLegacyVat = await applyAllowedVatRateToLegacyPricingLines(booking, normalizedPricing);
    const canonicalPricingLines = await canonicalizePricingLineVat(booking, pricingWithLegacyVat.lines || []);
    const vatValidation = await validatePricingLinesAgainstAllowedVat(booking, canonicalPricingLines);
    if (!vatValidation.valid) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_VAT_RATE', message: vatValidation.message } });
    }
    await syncQuotationVatDecision(booking, canonicalPricingLines);

    const now = new Date();
    const versionNumber = 1;
    const commissionPercent = await getSafeCommissionPercent();
    const customerTotals = await buildQuoteCustomerTotalsWithDiscounts({
      booking,
      totalAmount: normalizedTotalAmount,
      pricingLines: canonicalPricingLines,
      commissionPercent,
      currency: currency || 'EUR',
      recordedAt: now,
    });
    const serviceLocation = quoteServiceLocationSnapshot(booking);
    // FT3-18b: the VAT parameters are part of the recorded quotation.
    let vatDetermination: any;
    try {
      vatDetermination = await resolveQuotationVatDetermination(booking, (serviceLocation as any)?.country || undefined);
    } catch (determinationError) {
      console.warn('Quotation VAT determination could not be recorded:', (determinationError as Error)?.message || determinationError);
    }

    const quoteVersion: any = {
      ...(vatDetermination ? { vatDetermination } : {}),
      version: versionNumber,
      scope,
      warrantyDuration,
      materialsIncluded,
      materials: materialsIncluded ? materials : [],
      description,
      pricingLines: canonicalPricingLines,
      totalAmount: normalizedTotalAmount,
      currency: currency || 'EUR',
      milestones: milestones ? milestones.map((m: any, i: number): IQuotationMilestone => ({
        title: m.title,
        description: m.description,
        amount: m.amount,
        dueCondition: m.dueDate ? 'custom_date' as const : (m.dueCondition || 'on_start'),
        customDueDate: m.dueDate ? new Date(m.dueDate) : m.customDueDate,
        order: i,
        status: 'pending',
      })) : [],
      ...(preparationDuration ? { preparationDuration } : {}),
      ...(executionStartDate ? { executionStartDate } : {}),
      executionDuration,
      bufferDuration: bufferDuration || undefined,
      validUntil: new Date(validUntil),
      createdAt: now,
      changeNote: changeNote || 'Initial quotation',
      createdBy: new mongoose.Types.ObjectId(userId),
      ...(customerTotals ? { customerTotals } : {}),
      ...(serviceLocation ? { serviceLocation } : {}),
    };
    // Server-calculated earliest feasible start from the quantity-aware
    // schedule engine (resource/calendar/lead-time/timezone). Read-only: no
    // reservation. Null when unavailable/insufficient (incl. professional-only
    // RFQs without a project), on error, or after a short timeout; never
    // blocks or stalls the quote write.
    // Bounded: errors and timeouts both store null (unknown).
    quoteVersion.firstPossibleStart = timing.firstPossibleStart
      ?? await computeQuoteFirstPossibleStartBounded(booking, {
        executionDuration,
        preparationDuration,
        bufferDuration: bufferDuration || undefined,
      });

    booking.quoteVersions = [quoteVersion];
    booking.currentQuoteVersion = 1;
    booking.status = 'quoted';
    booking.statusHistory.push({
      status: 'quoted',
      timestamp: now,
      updatedBy: new mongoose.Types.ObjectId(userId),
      note: 'Quotation submitted by professional'
    });

    if (!booking.quotationNumber) {
      booking.quotationNumber = await getNextQuotationNumber();
    }
    booking.quoteVersions[0].quotationNumber = `${booking.quotationNumber}-v${versionNumber}`;

    await withAnonymizationWriteFence([userId], async (session) => {
      await booking.save(session ? { session } : undefined);
    });
    // FT2-14: the bounded save-time computation often times out; finish it
    // after the response with a larger budget so the quotes table gets it.
    if (quoteVersion.firstPossibleStart == null) {
      waitUntil(completeQuoteFirstPossibleStart(String(booking._id), versionNumber, {
        executionDuration, preparationDuration, bufferDuration: bufferDuration || undefined,
      }));
    }

    const customer = booking.customer as any;
    const professional = booking.professional as any;

    try {
      // The email follows the recorded quotation price: the same
      // customer-facing gross (commission + VAT) the quotation page shows.
      const customerAmount = customerTotals?.totalWithVat
        ?? +(normalizedTotalAmount * (1 + commissionPercent / 100)).toFixed(2);
      const profDisplayName = getProfessionalDisplayName(professional);
      const isDirect = booking.rfqResponse === undefined || booking.rfqResponse === null;
      const customerId = customer._id?.toString?.() || customer.id;
      if (customerId) {
        await notify({
          userId: customerId,
          actorId: userId,
          eventKey: 'customer.quotation_received',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            professionalName: profDisplayName,
            quotationNumber: booking.quotationNumber || '',
            amount: customerAmount,
            isDirectQuotation: isDirect,
          },
        });
      }
    } catch (e) {
      console.error('Failed to notify quotation received:', e);
    }

    await sendQuotationChatMessage(booking, versionNumber, scope, customerTotals?.totalWithVat ?? normalizedTotalAmount, currency || 'EUR', validUntil, false);

    return res.json({
      success: true,
      data: {
        message: 'Quotation submitted successfully',
        booking: bookingForRequest(booking, (req as any).user),
        quotationNumber: booking.quotationNumber,
      }
    });
  } catch (error: any) {
    if (error instanceof UserFacingError) {
      return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    }
    console.error('Error submitting quotation:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Professional edits quotation (creates new version)
 * Allowed when status is quoted or quote_rejected
 */
export const editQuotation = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const {
      scope,
      warrantyDuration,
      materialsIncluded,
      materials,
      description,
      totalAmount,
      pricingLines,
      currency,
      milestones,
      executionDuration,
      bufferDuration,
      validUntil,
      changeNote,
    } = req.body;

    // Same validations as submitQuotation
    if (!scope || scope.length < 10 || scope.length > 100) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Scope must be between 10 and 100 characters' } });
    }
    if (!description) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Description is required' } });
    }
    const normalizedPricing = normalizePricingLines(pricingLines, totalAmount, description);
    if (normalizedPricing.error) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: normalizedPricing.error } });
    }
    const normalizedTotalAmount = normalizedPricing.totalAmount || 0;

    if (!normalizedTotalAmount || normalizedTotalAmount <= 0) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Total amount must be greater than 0' } });
    }
    if (!changeNote) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Change note is required when editing a quotation' } });
    }
    if (typeof materialsIncluded !== 'boolean') {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Please specify whether materials are included' } });
    }

    if (milestones && milestones.length > 0) {
      const milestoneSum = milestones.reduce((sum: number, m: any) => sum + (m.amount || 0), 0);
      if (Math.abs(milestoneSum - normalizedTotalAmount) > 0.01) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Sum of milestone amounts must equal total amount' } });
      }
    }

    const booking = await Booking.findById(bookingId)
      .populate('customer', 'name email customerType location vatNumber isVatVerified businessName companyAddress isAnonymized deletedAt')
      .populate('professional', 'name username email businessInfo isAnonymized deletedAt')
      .populate('project', 'serviceConfigurationId category service areaOfWork distance vatProfessionalAnswers renovationPlanning');

    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    if (booking.professional?._id?.toString() !== userId) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only the assigned professional can edit the quotation' } });
    }

    if (!['quoted', 'quote_rejected'].includes(booking.status)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'Quotation can only be edited when status is quoted or quote_rejected' } });
    }

    const timing = await resolveQuoteTiming(booking, req.body, { requirePreparation: false });
    if (timing.error !== undefined) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: timing.error } });
    }
    const { preparationDuration, executionStartDate } = timing;

    const editLocationError = applyQuotationServiceLocation(booking, (req.body as any)?.serviceLocation);
    if (editLocationError) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: editLocationError } });
    }

    const pricingWithLegacyVat = await applyAllowedVatRateToLegacyPricingLines(booking, normalizedPricing);
    const canonicalPricingLines = await canonicalizePricingLineVat(booking, pricingWithLegacyVat.lines || []);
    const vatValidation = await validatePricingLinesAgainstAllowedVat(booking, canonicalPricingLines);
    if (!vatValidation.valid) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_VAT_RATE', message: vatValidation.message } });
    }
    await syncQuotationVatDecision(booking, canonicalPricingLines);

    const now = new Date();
    const newVersionNumber = (booking.quoteVersions?.length || 0) + 1;
    if (!booking.quotationNumber) {
      // Stable quotation identity is assigned before the version row is
      // serialized. Legacy bookings can have versions without the parent
      // number; the version link must never read "undefined-vN".
      booking.quotationNumber = await getNextQuotationNumber();
    }
    const commissionPercent = await getSafeCommissionPercent();
    const customerTotals = await buildQuoteCustomerTotalsWithDiscounts({
      booking,
      totalAmount: normalizedTotalAmount,
      pricingLines: canonicalPricingLines,
      commissionPercent,
      currency: currency || 'EUR',
      recordedAt: now,
    });
    const serviceLocation = quoteServiceLocationSnapshot(booking);
    // FT3-18b: the VAT parameters are part of the recorded quotation.
    let vatDetermination: any;
    try {
      vatDetermination = await resolveQuotationVatDetermination(booking, (serviceLocation as any)?.country || undefined);
    } catch (determinationError) {
      console.warn('Quotation VAT determination could not be recorded:', (determinationError as Error)?.message || determinationError);
    }

    const quoteVersion: any = {
      ...(vatDetermination ? { vatDetermination } : {}),
      version: newVersionNumber,
      quotationNumber: `${booking.quotationNumber}-v${newVersionNumber}`,
      scope,
      warrantyDuration,
      materialsIncluded,
      materials: materialsIncluded ? materials : [],
      description,
      pricingLines: canonicalPricingLines,
      totalAmount: normalizedTotalAmount,
      currency: currency || 'EUR',
      milestones: milestones ? milestones.map((m: any, i: number): IQuotationMilestone => ({
        title: m.title,
        description: m.description,
        amount: m.amount,
        dueCondition: m.dueDate ? 'custom_date' as const : (m.dueCondition || 'on_start'),
        customDueDate: m.dueDate ? new Date(m.dueDate) : m.customDueDate,
        order: i,
        status: 'pending',
      })) : [],
      ...(preparationDuration ? { preparationDuration } : {}),
      ...(executionStartDate ? { executionStartDate } : {}),
      executionDuration,
      bufferDuration: bufferDuration || undefined,
      validUntil: new Date(validUntil),
      createdAt: now,
      changeNote,
      createdBy: new mongoose.Types.ObjectId(userId),
      ...(customerTotals ? { customerTotals } : {}),
      ...(serviceLocation ? { serviceLocation } : {}),
    };
    // Bounded: errors and timeouts both store null (unknown).
    quoteVersion.firstPossibleStart = timing.firstPossibleStart
      ?? await computeQuoteFirstPossibleStartBounded(booking, {
        executionDuration,
        preparationDuration,
        bufferDuration: bufferDuration || undefined,
      });

    // Capture the state this edit was based on, so the write below cannot
    // overwrite a concurrent accept/reject/version bump (lost update).
    const baseStatus = booking.status;
    const baseVersion = booking.currentQuoteVersion ?? null;

    booking.quoteVersions.push(quoteVersion);
    booking.currentQuoteVersion = newVersionNumber;
    booking.status = 'quoted';
    booking.customerRejectionReason = undefined;
    booking.statusHistory.push({
      status: 'quoted',
      timestamp: now,
      updatedBy: new mongoose.Types.ObjectId(userId),
      note: `Quotation updated (v${newVersionNumber}): ${changeNote}`
    });

    let savedBooking: any = null;
    // Anonymization write fence + optimistic guard: the update only applies when
    // the booking is still in the state this edit was based on, and it stays
    // inside the fence so a concurrent anonymization cannot interleave.
    await withAnonymizationWriteFence([userId], async (session) => {
      savedBooking = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          status: baseStatus,
          ...(baseVersion != null
            ? { currentQuoteVersion: baseVersion }
            : { $or: [{ currentQuoteVersion: null }, { currentQuoteVersion: { $exists: false } }] }),
        },
        {
          $set: {
            quotationNumber: booking.quotationNumber,
            quoteVersions: booking.quoteVersions,
            currentQuoteVersion: newVersionNumber,
            status: 'quoted',
          },
          $unset: { customerRejectionReason: 1 },
          $push: {
            statusHistory: {
              status: 'quoted',
              timestamp: now,
              updatedBy: new mongoose.Types.ObjectId(userId),
              note: `Quotation updated (v${newVersionNumber}): ${changeNote}`,
            },
          },
        },
        { new: true, ...(session ? { session } : {}) },
      );
    });
    if (!savedBooking) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'QUOTE_STATE_CONFLICT',
          message: 'This quotation changed while you were editing it. Reload and try again.',
        },
      });
    }
    // FT2-14: finish a timed-out first-possible-start after the response.
    if (quoteVersion.firstPossibleStart == null) {
      waitUntil(completeQuoteFirstPossibleStart(String(booking._id), newVersionNumber, {
        executionDuration, preparationDuration, bufferDuration: bufferDuration || undefined,
      }));
    }

    const customer = booking.customer as any;
    const professional = booking.professional as any;

    try {
      const customerId = customer._id?.toString?.() || customer.id;
      if (customerId) {
        await notify({
          userId: customerId,
          actorId: userId,
          eventKey: 'customer.quotation_updated',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            professionalName: getProfessionalDisplayName(professional),
            quotationNumber: booking.quotationNumber || '',
            quoteVersion: newVersionNumber,
          },
        });
      }
    } catch (e) {
      console.error('Failed to notify quotation updated:', e);
    }

    await sendQuotationChatMessage(booking, newVersionNumber, scope, customerTotals?.totalWithVat ?? normalizedTotalAmount, currency || 'EUR', validUntil, true);

    return res.json({
      success: true,
      data: {
        message: `Quotation updated to version ${newVersionNumber}`,
        booking: bookingForRequest(savedBooking, (req as any).user),
        version: newVersionNumber,
      }
    });
  } catch (error: any) {
    if (error instanceof UserFacingError) {
      return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    }
    console.error('Error editing quotation:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Customer accepts or rejects a quotation
 * Accept → copies milestones, status → quote_accepted, creates payment intent
 * Reject → requires reason, status → quote_rejected
 */
export const customerRespondToQuotation = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);
    const { action, rejectionReason } = req.body;
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    if (!action || !['accepted', 'rejected'].includes(action)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_ACTION', message: "Action must be 'accepted' or 'rejected'" } });
    }

    const booking = await Booking.findById(bookingId)
      .populate('customer', 'name email isAnonymized deletedAt')
      .populate('professional', 'name username email businessInfo isAnonymized deletedAt');

    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    if (booking.customer._id.toString() !== userId) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only the customer can respond to quotations' } });
    }

    if (booking.status !== 'quoted') {
      return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'Can only respond to quotations when status is quoted' } });
    }

    const now = new Date();
    const currentVersion = booking.quoteVersions?.find(v => v.version === booking.currentQuoteVersion);
    const customer = booking.customer as any;
    const professional = booking.professional as any;

    if (action === 'rejected') {
      if (!rejectionReason) {
        return res.status(400).json({ success: false, error: { code: 'REASON_REQUIRED', message: 'Rejection reason is required' } });
      }

      const versionLabel = currentVersion ? ` v${currentVersion.version}` : '';
      const customerObjectId = new mongoose.Types.ObjectId(userId);
      const versionGuard = booking.currentQuoteVersion != null
        ? { currentQuoteVersion: booking.currentQuoteVersion }
        : {};
      const rejectFields: Record<string, any> = {
        status: 'quote_rejected',
        customerRejectionReason: rejectionReason,
        ...(currentVersion
          ? {
              'quoteVersions.$[rejectedVersion].rejectedAt': now,
              'quoteVersions.$[rejectedVersion].rejectionReason': rejectionReason,
              'quoteVersions.$[rejectedVersion].rejectedBy': customerObjectId,
            }
          : {}),
      };
      const rejectedBooking = await withAnonymizationWriteFence([userId], async (session) => Booking.findOneAndUpdate(
        { _id: booking._id, status: 'quoted', ...versionGuard },
        {
          $set: rejectFields,
          $push: {
            statusHistory: {
              status: 'quote_rejected',
              timestamp: now,
              updatedBy: customerObjectId,
              note: `Customer rejected quotation${versionLabel}: ${rejectionReason}`,
            },
          },
        },
        {
          new: true,
          ...(currentVersion
            ? { arrayFilters: [{ 'rejectedVersion.version': Number(currentVersion.version) }] }
            : {}),
          ...(session ? { session } : {}),
        },
      ));
      if (!rejectedBooking) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_STATUS', message: 'Can only respond to quotations when status is quoted' },
        });
      }

      try {
        const professionalId = professional._id?.toString?.() || professional.id;
        if (professionalId) {
          await notify({
            userId: professionalId,
            actorId: userId,
            eventKey: 'professional.quote_rejected',
            entityType: 'booking',
            entityId: String(booking._id),
            context: {
              bookingId: String(booking._id),
              customerName: customer.name,
              quotationNumber: booking.quotationNumber || '',
              reason: rejectionReason,
            },
          });
        }
      } catch (e) {
        console.error('Failed to notify quotation rejected:', e);
      }

      return res.json({
        success: true,
        data: { message: 'Quotation rejected', booking: bookingForRequest(rejectedBooking, (req as any).user) }
      });
    }

    // Accept. The update is conditional on the status/version that was
    // validated above, so an overlapping edit or double response cannot bind
    // a superseded version or append a second acceptance fact.
    const acceptSet: Record<string, any> = {
      status: 'quote_accepted',
      quote: {
        amount: currentVersion?.totalAmount || 0,
        currency: currentVersion?.currency || 'EUR',
        description: currentVersion?.description,
        validUntil: currentVersion?.validUntil,
        // Required on IQuote: the final `now` keeps the field set when neither source has a date.
        submittedAt: currentVersion?.createdAt || booking.quote?.submittedAt || now,
        submittedBy: booking.professional!._id,
      },
    };
    if (currentVersion?.milestones && currentVersion.milestones.length > 0) {
      acceptSet.milestonePayments = currentVersion.milestones.map(m => ({
        title: m.title,
        amount: m.amount,
        description: m.description,
        dueCondition: m.dueCondition,
        customDueDate: m.customDueDate,
        order: m.order,
        status: 'pending' as const,
        workStatus: 'pending',
      }));
    }
    if (currentVersion) {
      acceptSet.acceptedQuoteVersion = Number(currentVersion.version);
      acceptSet.acceptedQuotationNumber = currentVersion.quotationNumber;
    }
    // Offline renovation planning: the quotation sets the start date, so the
    // booking gets its schedule now and the customer picks no date.
    const offlineStart = quoteExecutionStartDate(currentVersion);
    if (offlineStart) {
      const schedule = await buildOfflineQuoteSchedule(booking, currentVersion, offlineStart, now);
      if (!schedule.ok) {
        return res.status(400).json({ success: false, error: { code: 'QUOTE_START_DATE_PASSED', message: QUOTE_START_DATE_PASSED_MESSAGE } });
      }
      Object.assign(acceptSet, schedule.fields);
    }
    const versionGuard = booking.currentQuoteVersion != null
      ? { currentQuoteVersion: booking.currentQuoteVersion }
      : {};
    const acceptedBooking = await withAnonymizationWriteFence([userId], async (session) => Booking.findOneAndUpdate(
      { _id: booking._id, status: 'quoted', ...versionGuard },
      {
        $set: acceptSet,
        $push: {
          statusHistory: {
            status: 'quote_accepted',
            timestamp: now,
            updatedBy: new mongoose.Types.ObjectId(userId),
            note: 'Customer accepted quotation',
          },
        },
      },
      { new: true, ...(session ? { session } : {}) },
    ));
    if (!acceptedBooking) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_STATUS', message: 'Can only respond to quotations when status is quoted' },
      });
    }

    try {
      const professionalId = professional._id?.toString?.() || professional.id;
      if (professionalId) {
        await notify({
          userId: professionalId,
          actorId: userId,
          eventKey: 'professional.quote_accepted',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            customerName: customer.name,
            quotationNumber: booking.quotationNumber || '',
          },
        });
      }
    } catch (e) {
      console.error('Failed to notify quotation accepted:', e);
    }

    return res.json({
      success: true,
      data: {
        message: offlineStart
          ? 'Quotation accepted. The start date is set in the quotation: please proceed to payment.'
          : 'Quotation accepted. Please complete the booking wizard to select your start date and proceed to payment.',
        booking: bookingForRequest(acceptedBooking, (req as any).user),
        requiresBookingWizard: true,
      }
    });
  } catch (error: any) {
    if (error instanceof UserFacingError) {
      return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    }
    console.error('Error responding to quotation:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Professional creates a direct quotation (entry point 1.2)
 * Creates a new booking in draft_quote status
 */
export const createDirectQuotation = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?._id?.toString();
    const { customerId, projectId, selectedSubprojectIndex } = req.body;

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid customer ID is required' } });
    }

    const [professional, customer] = await Promise.all([
      User.findById(userId),
      User.findById(customerId),
    ]);

    if (!professional || professional.role !== 'professional') {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only professionals can create direct quotations' } });
    }

    if (!customer || customer.role !== 'customer') {
      return res.status(400).json({ success: false, error: { code: 'INVALID_CUSTOMER', message: 'Customer not found' } });
    }

    if (isAnonymizedAccount(customer) || isAnonymizedAccount(professional)) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'ACCOUNT_UNAVAILABLE',
          message: 'One of the accounts is no longer available for a new quotation.',
        },
      });
    }

    if (!customer.location || !customer.location.coordinates || customer.location.coordinates.length !== 2) {
      return res.status(400).json({ success: false, error: { code: 'NO_LOCATION', message: 'Customer does not have a location set' } });
    }

    let linkedProject: any = null;
    if (projectId) {
      if (!mongoose.Types.ObjectId.isValid(projectId)) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid project ID format' } });
      }
    }
    if (projectId && mongoose.Types.ObjectId.isValid(projectId)) {
      linkedProject = await Project.findById(projectId);
      if (!linkedProject) {
        return res.status(400).json({ success: false, error: { code: 'INVALID_PROJECT', message: 'Project not found' } });
      }
      if (linkedProject.professionalId?.toString() !== userId) {
        return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'You can only link to your own projects' } });
      }
      if (linkedProject.status !== 'published') {
        return res.status(400).json({ success: false, error: { code: 'PROJECT_NOT_PUBLISHED', message: 'Project must be published to link a quotation' } });
      }

      if (typeof selectedSubprojectIndex !== 'undefined') {
        const parsedIdx = typeof selectedSubprojectIndex === 'number'
          ? selectedSubprojectIndex
          : typeof selectedSubprojectIndex === 'string'
          ? Number.parseInt(selectedSubprojectIndex, 10)
          : Number.NaN;

        if (
          !Number.isInteger(parsedIdx) ||
          parsedIdx < 0 ||
          !Array.isArray(linkedProject.subprojects) ||
          parsedIdx >= linkedProject.subprojects.length
        ) {
          return res.status(400).json({ success: false, error: { code: 'INVALID_SUBPROJECT', message: 'Invalid subproject index' } });
        }
      }
    }

    const resolvedSubprojectIndex = linkedProject
      ? resolveLinkedSubprojectIndex(linkedProject, selectedSubprojectIndex)
      : undefined;

    // Resolve the VAT decision up front so quotation VAT rate options and
    // checkout use the correct country/B2B rules for this customer.
    const linkedProjectService = Array.isArray(linkedProject?.services) && linkedProject.services.length > 0
      ? linkedProject.services[0]
      : null;
    const vatDecision = await resolveVatDecisionFromConfig({
      serviceConfigurationId: linkedProject?.serviceConfigurationId?.toString(),
      category: linkedProjectService?.category || linkedProject?.category,
      service: linkedProjectService?.service || linkedProject?.service,
      areaOfWork: linkedProjectService?.areaOfWork || linkedProject?.areaOfWork,
      country: customer.location?.country || linkedProject?.distance?.countryCode,
      bookingCountry: linkedProject?.distance?.countryCode || customer.location?.country,
      businessCountry: firstVatCountry(customer.companyAddress?.country, customer.location?.country),
      answers: {},
      professionalAnswers: getProfessionalAnswersFromProject(linkedProject),
      customerType: customer.customerType || 'individual',
      vatNumber: customer.vatNumber,
      isVatVerified: customer.isVatVerified,
    });

    const bookingData: any = {
      customer: customerId,
      professional: userId,
      bookingType: linkedProject ? 'project' : 'professional',
      status: 'draft_quote',
      ...(linkedProject && { project: linkedProject._id }),
      ...(typeof resolvedSubprojectIndex === 'number'
        ? { selectedSubprojectIndex: resolvedSubprojectIndex }
        : {}),
      vatDecision: { ...vatDecision, answers: [] },
      location: {
        type: 'Point',
        coordinates: customer.location.coordinates,
        address: customer.location.address,
        city: customer.location.city,
        country: customer.location.country,
        postalCode: customer.location.postalCode,
      },
      rfqData: {
        serviceType: linkedProject?.title || 'Direct Quotation',
        description: linkedProject
          ? `Direct quotation for project: ${linkedProject.title}`
          : `Direct quotation from ${professional.username || professional.name}`,
        answers: [],
      },
      statusHistory: [{
        status: 'draft_quote',
        timestamp: new Date(),
        updatedBy: new mongoose.Types.ObjectId(userId),
        note: linkedProject
          ? `Professional-initiated quotation linked to project: ${linkedProject.title}`
          : 'Professional-initiated direct quotation',
      }],
    };

    const vatQuestionsForSnapshot = await loadVatQuestionDefinitions(
      linkedProject?.serviceConfigurationId?.toString(),
    );
    captureBookingSnapshotIfMissing({
      booking: bookingData,
      project: linkedProject,
      customer,
      professional,
      source: 'direct_quotation_creation',
      vatQuestions: vatQuestionsForSnapshot,
    });

    const booking = await withAnonymizationWriteFence(
      [userId, customerId],
      async (session) => {
        const [created] = await Booking.create([bookingData], { session });
        return created;
      },
    );

    return res.status(201).json({
      success: true,
      data: {
        message: 'Direct quotation draft created',
        bookingId: booking._id.toString(),
        booking: bookingForRequest(booking, (req as any).user),
      }
    });
  } catch (error: any) {
    if (error instanceof UserFacingError) {
      return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    }
    console.error('Error creating direct quotation:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Get list of customers with active conversations for this professional
 */
export const getActiveCustomers = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const conversations = await Conversation.find({
      professionalId: new mongoose.Types.ObjectId(userId),
      status: 'active',
    })
      .populate('customerId', 'name email phone customerType location isAnonymized deletedAt')
      .sort({ lastMessageAt: -1 });

    const customers = conversations
      .map((conv: any) => conv.customerId)
      .filter(Boolean)
      .map((customer: any) => maskAnonymizedUser(customer))
      // Deduplicate by _id
      .filter((customer: any, index: number, arr: any[]) =>
        arr.findIndex((c: any) => c._id.toString() === customer._id.toString()) === index
      );

    return res.json({
      success: true,
      data: { customers }
    });
  } catch (error: any) {
    console.error('Error getting active customers:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Get active projects for this professional (for linking direct quotes)
 */
export const getActiveProjects = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?._id?.toString();
    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const projects = await Project.find({
      professionalId: new mongoose.Types.ObjectId(userId),
      status: 'published',
    })
      .select('title category service subprojects')
      .sort({ createdAt: -1 })
      .limit(50);

    return res.json({ success: true, data: { projects } });
  } catch (error: any) {
    console.error('Error getting active projects:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Get all quote versions for a booking
 */
export const getQuotationVersions = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const booking = await Booking.findById(bookingId).select('quoteVersions currentQuoteVersion quotationNumber customer professional project')
      .populate('project', 'professionalId')
      .populate('customer', '_id isAnonymized deletedAt')
      .populate('professional', '_id isAnonymized deletedAt');

    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    if (!canViewBooking(req.user, booking)) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authorized to view this quotation' } });
    }
    const viewerRole = resolveBookingViewerRole(req.user, booking);
    const adminAccess = viewerRole === 'admin' ? await resolveBookingAdminAccess(req.user) : undefined;
    if (viewerRole === 'admin' && !adminAccess?.bookings) {
      return res.status(403).json({ success: false, error: { code: 'ADMIN_PERMISSION_DENIED', message: 'Not authorized to view this quotation' } });
    }

    return res.json({
      success: true,
      data: {
        quotationNumber: booking.quotationNumber,
        currentVersion: booking.currentQuoteVersion,
        versions: quotationForViewer(bookingForRequest(booking, req.user).quoteVersions || [], viewerRole, adminAccess?.payments === true),
      }
    });
  } catch (error: any) {
    console.error('Error getting quotation versions:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Professional updates milestone work status
 */
export const updateMilestoneWorkStatus = async (req: Request, res: Response) => {
  try {
    const { bookingId, index } = params(req.params);
    const { action } = req.body;
    const milestoneIndex = parseInt(index, 10);
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    if (isNaN(milestoneIndex) || milestoneIndex < 0) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_INDEX', message: 'Invalid milestone index' } });
    }

    if (!action || !['start', 'complete'].includes(action)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_ACTION', message: "Action must be 'start' or 'complete'" } });
    }

    const booking = await Booking.findById(bookingId)
      .select('customer professional status actualStartDate milestonePayments statusHistory bookingType project')
      .populate('project', 'professionalId');
    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    const isAuthorized = booking.bookingType === 'project'
      ? (booking.project as any)?.professionalId?.toString() === userId
      : booking.professional?.toString() === userId;
    if (!isAuthorized) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only the assigned professional can update milestone progress' } });
    }

    if (!['booked', 'in_progress'].includes(booking.status)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'Milestone progress can only be updated when booking is booked or in progress' } });
    }

    if (!booking.milestonePayments || milestoneIndex >= booking.milestonePayments.length) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_MILESTONE', message: 'Milestone not found' } });
    }

    const milestone = booking.milestonePayments[milestoneIndex];
    const previousMilestones = booking.milestonePayments.slice(0, milestoneIndex);
    const now = new Date();
    let customerEvent: 'customer.booking_started' | 'customer.completion_requested' | null = null;

    if (milestone.workStatus === 'completed') {
      return res.status(400).json({ success: false, error: { code: 'MILESTONE_ALREADY_COMPLETED', message: 'Completed milestones cannot be modified' } });
    }

    if (action === 'start') {
      const hasIncompletePrevious = previousMilestones.some((item) => item.workStatus !== 'completed');
      if (hasIncompletePrevious) {
        return res.status(400).json({ success: false, error: { code: 'PREVIOUS_INCOMPLETE', message: 'Previous milestones must be completed first' } });
      }

      milestone.workStatus = 'in_progress';
      milestone.startedAt = milestone.startedAt || now;

      if (booking.status === 'booked') {
        booking.status = 'in_progress';
        booking.actualStartDate = booking.actualStartDate || now;
        booking.statusHistory.push({
          status: 'in_progress',
          timestamp: now,
          updatedBy: new mongoose.Types.ObjectId(userId),
          note: `Milestone started: ${milestone.title}`,
        });

        customerEvent = 'customer.booking_started';
      }
    }

    if (action === 'complete') {
      if (milestone.workStatus !== 'in_progress') {
        return res.status(400).json({ success: false, error: { code: 'MILESTONE_NOT_STARTED', message: 'Start the milestone before marking it complete' } });
      }

      milestone.workStatus = 'completed';
      milestone.startedAt = milestone.startedAt || now;
      milestone.completedAt = milestone.completedAt || now;

      const allCompleted = booking.milestonePayments.every((m) => m.workStatus === 'completed');
      if (allCompleted && booking.status === 'in_progress') {
        booking.status = 'professional_completed';
        booking.professionalCompletedAt = now;
        booking.statusHistory.push({
          status: 'professional_completed',
          timestamp: now,
          updatedBy: new mongoose.Types.ObjectId(userId),
          note: 'All milestones completed',
        });

        customerEvent = 'customer.completion_requested';
      }
    }

    if (action === 'complete') {
      // CodeRabbit round 5: a refund request computing its amount holds the
      // booking's refund lease. Completing now could leave this milestone in
      // that refund, so the save matches only while no lease is active.
      (booking as any).$where = noLiveRefundLease(now);
    }
    try {
      await withAnonymizationWriteFence([userId], async (session) => {
        await booking.save(session ? { session } : undefined);
      });
    } catch (saveError: any) {
      // A save that matched nothing (versioned docs raise VersionError) while
      // a live refund lease exists was stopped by the lease.
      if (action === 'complete' && ['DocumentNotFoundError', 'VersionError'].includes(saveError?.name)
        && await Booking.exists({ _id: booking._id, 'refundLease.until': { $gt: now } })) {
        return res.status(409).json({ success: false, error: { code: 'REFUND_IN_PROGRESS', message: 'A refund of this booking is being processed. Try again in a moment.' } });
      }
      throw saveError;
    }

    const customerId = booking.customer?.toString?.();
    if (customerId && customerEvent) {
      try {
        const professional = await User.findById(userId)
          .select('name username businessInfo')
          .lean();
        await notify({
          userId: customerId,
          actorId: userId,
          ...(customerEvent === 'customer.booking_started'
            ? { subjectUserId: userId }
            : {}),
          eventKey: customerEvent,
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            professionalName: getProfessionalDisplayName(professional),
            ...(customerEvent === 'customer.completion_requested'
              ? { extraCostTotal: 0 }
              : {}),
          },
        });
      } catch (notificationError: any) {
        console.error(
          `Failed to notify ${customerEvent} after saving booking ${booking._id}:`,
          notificationError?.message || notificationError,
        );
      }
    }

    // A milestone start/completion can make the next milestone payable.
    // Customer-only here: the professional performed this action themselves.
    try {
      const { notifyMilestonePaymentDue } = await import('../../utils/notifications/milestonePaymentDue');
      await notifyMilestonePaymentDue(String(booking._id));
    } catch (milestoneDueError: any) {
      console.error(
        `Failed to notify milestone-due after saving booking ${booking._id}:`,
        milestoneDueError?.message || milestoneDueError,
      );
    }

    return res.json({
      success: true,
      data: {
        message: action === 'start' ? 'Milestone started successfully' : 'Milestone completed successfully',
        milestone: sanitizeMilestoneForViewer(booking.milestonePayments[milestoneIndex]),
        booking: bookingForRequest(booking, (req as any).user),
      }
    });
  } catch (error: any) {
    console.error('Error updating milestone work status:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to update milestone progress' } });
  }
};

/**
 * Get milestone payment status for a booking
 */
export const getMilestonePaymentStatus = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const booking = await Booking.findById(bookingId).select('milestonePayments customer professional status');

    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    const isCustomer = booking.customer.toString() === userId;
    const isProfessional = booking.professional?.toString() === userId;

    if (!isCustomer && !isProfessional) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authorized' } });
    }

    const milestones = booking.milestonePayments || [];
    const totalAmount = milestones.reduce((sum, m) => sum + m.amount, 0);
    const paidAmount = milestones.filter(m => m.status === 'paid').reduce((sum, m) => sum + m.amount, 0);
    const workCompletedAmount = milestones
      .filter((m: IBookingMilestone) => m.workStatus === 'completed')
      .reduce((sum, m) => sum + m.amount, 0);

    return res.json({
      success: true,
      data: {
        milestones: sanitizeMilestonesForViewer(milestones),
        totalAmount,
        paidAmount,
        remainingAmount: totalAmount - paidAmount,
        progress: totalAmount > 0 ? Math.round((paidAmount / totalAmount) * 100) : 0,
        workProgress: totalAmount > 0 ? Math.round((workCompletedAmount / totalAmount) * 100) : 0,
      }
    });
  } catch (error: any) {
    console.error('Error getting milestone status:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};

/**
 * Create payment intent for a specific milestone
 */
export const createMilestonePaymentIntent = async (req: Request, res: Response) => {
  try {
    const { bookingId, index } = params(req.params);
    const milestoneIndex = parseInt(index, 10);
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    if (isNaN(milestoneIndex) || milestoneIndex < 0) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_INDEX', message: 'Invalid milestone index' } });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } });
    }

    if (booking.customer.toString() !== userId) {
      return res.status(403).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Only the customer can pay milestones' } });
    }

    if (!booking.milestonePayments || milestoneIndex >= booking.milestonePayments.length) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_MILESTONE', message: 'Milestone not found' } });
    }

    const milestone = booking.milestonePayments[milestoneIndex];

    if (milestone.status === 'paid') {
      return res.status(400).json({ success: false, error: { code: 'ALREADY_PAID', message: 'This milestone is already paid' } });
    }

    const paymentResult = await createPaymentIntent(booking._id.toString(), userId, 0, milestoneIndex);

    if (!paymentResult.success) {
      return res.status(400).json({ success: false, error: paymentResult.error });
    }

    // Store payment intent on milestone only after successful payment
    booking.milestonePayments[milestoneIndex].stripePaymentIntentId = paymentResult.paymentIntentId;
    booking.milestonePayments[milestoneIndex].stripeClientSecret = paymentResult.clientSecret;
    await withAnonymizationWriteFence([userId], async (session) => {
      await booking.save(session ? { session } : undefined);
    });

    return res.json({
      success: true,
      data: {
        clientSecret: paymentResult.clientSecret,
        milestone: booking.milestonePayments[milestoneIndex],
      }
    });
  } catch (error: any) {
    console.error('Error creating milestone payment intent:', error);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't complete this request. Please try again." } });
  }
};
