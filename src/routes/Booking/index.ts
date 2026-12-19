import express from 'express';
import { cancelIntake, getBookingIntakeSlots, requestIntakeReschedule, respondToIntakeRequest, respondToIntakeReschedule } from "../../handlers/Booking/renovationIntake";
import {
  createBooking,
  getMyBookings,
  getMyPayments,
  getMyDisputes,
  getBookingById,
  submitPostBookingAnswers,
  submitQuote,
  updateBookingStatus,
  cancelBooking,
  uploadRFQAttachment,
  proceedAtStandardVatRate,
  previewVatDecision,
  abandonCheckout,
} from '../../handlers/Booking';
import {
  respondToQuoteWithPayment,
  ensurePaymentIntent,
  reconcileBookingPayments,
  updateBookingStatusWithPayment,
  setBookingSchedule,
  requestBookingReschedule,
  respondToBookingReschedule,
  extendBookingExecution,
} from '../../handlers/Booking/payment-integration';
import { getDiscountPreview } from '../../handlers/Booking/discountPreview';
import { updateBookingPlanning } from '../../handlers/Booking/planning';
import {
  listProfessionalRefundRequests,
  getBookingCancellationRequest,
  professionalRespondToCancellation,
  customerRespondToCounterOffer,
} from '../../handlers/Booking/refundNegotiation';
import { submitCustomerReview, submitProfessionalReview, replyToCustomerReview } from '../../handlers/Booking/reviews';
import {
  professionalCompleteBooking,
  customerConfirmCompletion,
  createExtraCostPaymentIntent,
  customerDisputeExtraCosts,
  uploadDisputeAttachments,
} from '../../handlers/Booking/completion';
import { protect } from '../../middlewares/auth';
import { upload, rfqUpload, uploadReviewImages } from '../../utils/s3Upload';
import { getBookingDetails, getBookingActivity } from '../../handlers/Booking/details';

const router = express.Router();

// All routes require authentication
router.use(protect);

// Create booking (RFQ submission) - Customer only
router.post('/create', createBooking);

// Preview VAT decision for the booking wizard (before booking creation)
router.post('/vat-preview', previewVatDecision);

// Upload RFQ attachment (10MB limit)
router.post('/rfq-upload', rfqUpload.single('file'), uploadRFQAttachment);

// Get all bookings for current user
router.get('/my-bookings', getMyBookings);

// Get payment history for current customer
router.get('/my-payments', getMyPayments);

// Get disputes for the current user (customer or professional party)
router.get('/disputes/mine', getMyDisputes);

// Professional's incoming customer refund requests (must precede /:bookingId)
router.get('/refund-requests', listProfessionalRefundRequests);

// Get single booking by ID
router.get('/:bookingId', getBookingById);

// Read-only normalized details/activity (same authorization as the booking)
router.get('/:bookingId/details', getBookingDetails);
router.get('/:bookingId/activity', getBookingActivity);

// Customer opts to proceed at standard VAT when RFQ review was triggered
router.post('/:bookingId/vat-proceed-standard', proceedAtStandardVatRate);

// Submit post-booking answers (Customer only)
router.post('/:bookingId/post-booking-answers', submitPostBookingAnswers);

// Submit quote - Professional only
router.post('/:bookingId/quote', submitQuote);

// Discount preview - Customer only (before accepting quote)
router.get('/:bookingId/discount-preview', getDiscountPreview);

// Respond to quote (accept/reject) - Customer only - WITH PAYMENT INTEGRATION
router.post('/:bookingId/respond', respondToQuoteWithPayment);
router.post('/:bookingId/payment-intent', ensurePaymentIntent);
// 19E: customer/professional re-check of the booking's payments against Stripe
router.post('/:bookingId/payments/reconcile', reconcileBookingPayments);
// FT2-4B: payment page back button (unpaid wizard checkout only)
router.post('/:bookingId/checkout/abandon', abandonCheckout);
router.post('/:bookingId/schedule', setBookingSchedule);
router.post('/:bookingId/reschedule-request', requestBookingReschedule);
router.post('/:bookingId/respond-reschedule', respondToBookingReschedule);
// Renovation RFQ intake meeting
router.get('/:bookingId/intake/slots', getBookingIntakeSlots);
router.post('/:bookingId/intake/respond', respondToIntakeRequest);
router.post('/:bookingId/intake/cancel', cancelIntake);
router.post('/:bookingId/intake/reschedule', requestIntakeReschedule);
router.post('/:bookingId/intake/reschedule/respond', respondToIntakeReschedule);
router.post('/:bookingId/extend-execution', extendBookingExecution);
router.put('/:bookingId/planning', updateBookingPlanning);

// Update booking status (with automatic payment transfer on completion)
router.put('/:bookingId/status', updateBookingStatusWithPayment);

// Completion flow
router.post('/:bookingId/professional-complete', upload.array('attachments', 10), professionalCompleteBooking);
router.post('/:bookingId/customer-confirm-completion', customerConfirmCompletion);
router.post('/:bookingId/extra-cost-payment-intent', createExtraCostPaymentIntent);
router.post('/:bookingId/dispute-extra-costs', customerDisputeExtraCosts);
router.post('/:bookingId/dispute-upload', upload.array('files', 10), uploadDisputeAttachments);

// Cancel booking
router.post('/:bookingId/cancel', cancelBooking);

// Customer-triggered refund negotiation (customer ↔ professional)
router.get('/:bookingId/cancellation', getBookingCancellationRequest);
router.post('/:bookingId/cancellation/respond', professionalRespondToCancellation);
router.post('/:bookingId/cancellation/counter-response', customerRespondToCounterOffer);

// Reviews
router.post('/:bookingId/customer-review', uploadReviewImages.array('images', 2), submitCustomerReview);
router.post('/:bookingId/professional-review', submitProfessionalReview);
router.post('/:bookingId/customer-review/reply', replyToCustomerReview);

export default router;
