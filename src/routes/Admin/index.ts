import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import {
  getPendingProfessionals,
  getProfessionalDetails,
  requireAdmin,
  approveProfessional,
  rejectProfessional,
  suspendProfessional,
  reactivateProfessional,
  verifyIdProof,
  reviewIdChanges,
  getApprovalStats
} from "../../handlers/Admin/professionalApprovals";
import {
  getLoyaltyConfig,
  updateLoyaltyConfig,
  recalculateCustomerTiers,
  getLoyaltyAnalytics,
  getPointsConfig,
  updatePointsConfig,
  adjustUserPoints,
  getPointsAnalytics,
  getProfessionalLevelConfig,
  updateProfessionalLevelConfig,
  recalculateProfessionalLevels,
  listProfessionalManagement,
  updateProfessionalManagement,
  listCustomerManagement,
  updateCustomerManagement
} from "../../handlers/Admin/loyaltyManagement";
import {
  getAllServiceConfigurations,
  getServiceConfigurationById,
  createServiceConfiguration,
  updateServiceConfiguration,
  deleteServiceConfiguration,
  toggleServiceConfigurationActive,
  getCategories,
  getServicesByCategory
} from "../../handlers/Admin/serviceConfigurationManagement";
import {
  getCmsTranslationOverview,
  getContentTranslationStatus,
  listContentTranslations,
  runCmsTranslationBackfill,
  runContentTranslationBackfill,
  updateContentTranslation,
} from "../../handlers/Admin/contentTranslations";
import {
  getPayments,
  capturePayment,
  generatePaymentInvoice,
  generatePaymentCreditNote,
  createManualPaymentArtifact,
} from "../../handlers/Admin/payments";
import {
  getReferralConfig,
  updateReferralConfig,
  getReferralAnalytics,
  getReferralList,
  revokeReferral
} from "../../handlers/Admin/referralManagement";
import {
  getBacklinkConfig,
  updateBacklinkConfig,
  getBacklinkAnalytics,
  listBacklinkSubmissions,
  approveBacklink,
  rejectBacklink,
  revokeBacklink,
  reprocessBacklink,
} from "../../handlers/Admin/backlinkManagement";
import {
  getOdooCompanies,
  getPlatformSettings,
  updatePlatformSettings,
  updateSupportChatSetting,
  updateAutoConversionSetting,
} from "../../handlers/Admin/platformSettings";
import {
  getAdminReviews,
  hideReview,
  unhideReview,
  getHiddenReviews,
} from "../../handlers/Admin/reviewModeration";
import {
  getDisputes,
  getDisputeDetails,
  resolveDispute,
  getDisputeAnalytics,
  uploadDisputeResolutionAttachment,
} from "../../handlers/Admin/disputeManagement";
import { deleteUser } from "../../handlers/Admin/userDeletion";
import { getAdminNavigationBadges } from "../../handlers/Admin/navigationBadges";
import {
  getDashboardBaselines,
  resetAllDashboardBaselines,
  resetDashboardBaseline,
  undoDashboardBaseline,
} from "../../handlers/Admin/dashboardBaselines";
import {
  getFavoritesOverview,
  listAllFavorites,
  deleteFavorite,
} from "../../handlers/Admin/favoritesAdmin";
import { runWarrantyClaimChecks } from "../../utils/warrantyClaimChecks";
import { runRfqDeadlineCheck } from "../../utils/rfqDeadlineCheck";
import { runDisputeSlaCheck } from "../../utils/disputeSlaCheck";
import { runRefundNegotiationSlaCheck } from "../../utils/refundNegotiationSlaCheck";
import { runNotificationReminders } from "../../utils/notifications/runNotificationReminders";
import { retryStuckPeppolDispatches } from "../../utils/retryPeppolDispatches";
import { runCompletionAutoAccept } from "../../utils/notifications/runCompletionAutoAccept";
import { expirePendingReferrals } from "../../utils/referralSystem";
import {
  listCmsContent,
  getCmsContentById,
  createCmsContent,
  updateCmsContent,
  deleteCmsContent,
  uploadCmsImage,
  listFaqCategories,
  getCmsPreviewBySlug,
  listCmsLandingSlots,
  syncCmsLandingSlots,
  listCmsServiceOptions,
  translateCmsContent,
  getCmsTranslationStatus,
} from "../../handlers/Admin/cmsManagement";
import {
  listDiscountCodes,
  getDiscountCode,
  createDiscountCode,
  updateDiscountCode,
  deleteDiscountCode,
} from "../../handlers/Admin/discountCodes";
import {
  listSiteAnnouncements,
  getSiteAnnouncement,
  createSiteAnnouncement,
  updateSiteAnnouncement,
  setSiteAnnouncementActive,
  deleteSiteAnnouncement,
  getSiteAnnouncementTranslations,
  runSiteAnnouncementTranslations,
  saveSiteAnnouncementTranslation,
} from "../../handlers/Admin/siteAnnouncements";
import {
  listMarketingCampaigns,
  getMarketingCampaign,
  createMarketingCampaign,
  updateMarketingCampaign,
  deleteMarketingCampaign,
  duplicateMarketingCampaign,
  previewMarketingAudience,
  sendMarketingCampaignNow,
  refreshMarketingCampaignStats,
  syncMarketingSubscribers,
  listMarketingSubscribers,
  listMarketingTemplates,
  sendMarketingCampaignTestEmail,
  autoTranslateMarketingCampaign,
} from "../../handlers/Admin/marketingCampaigns";
import { uploadProfileImage as cmsImageMulter, upload as adminFileUpload } from "../../utils/s3Upload";
import { listMarketingServiceOptions } from "../../handlers/Admin/marketingServiceOptions";
import {
  deleteMarketingLead,
  importMarketingLeads,
  listMarketingLeadImports,
  listMarketingLeads,
  marketingLeadUpload,
  updateMarketingLead,
} from "../../handlers/Admin/marketingLeads";
import { getAdminSiteSettings, updateAdminSiteSettings } from "../../handlers/Admin/siteSettings";
import {
  adminListTickets,
  adminUpdateTicket,
  adminListMeetingRequests,
  adminUpdateMeetingRequest,
} from "../../handlers/Admin/support";
import {
  adminCreateSupportNote,
  adminGetSupportAvailability,
  adminGetSupportItem,
  adminListSupportItems,
  adminListSupportNotes,
  adminReplySupportItem,
  adminUpdateSupportItem,
  adminUpdateSupportMeeting,
} from "../../handlers/Admin/supportItems";
import {
  getSupportMeetingLinkSettings,
  updateSupportMeetingLinkSettings,
} from "../../handlers/Admin/supportMeetingLinkSettings";
import { listEmailLogs } from "../../handlers/Admin/emailLogs";
import {
  listCancellationRequests,
  getCancellationRequest,
  approveCancellationRequest,
  denyCancellationRequest,
} from "../../handlers/Admin/cancellationRequests";
import {
  listChatReports,
  getChatReport,
  resolveChatReport,
  adminGetConversation,
  adminGetConversationMessages,
  adminStartSupportChat,
  adminReplySupportChat,
  adminCloseSupportChat,
  adminGetConversationParticipant,
  adminGetBookingConversation,
  adminGetSupportUnreadCount,
  adminListSupportConversations,
} from "../../handlers/Admin/chatModeration";
import { getAdminBookingDetail, forceBookingStatus } from "../../handlers/Admin/bookingDetail";
import { listAdminBookings } from "../../handlers/Admin/adminBookingsList";
import {
  getKpiSummary,
  getKpiByRegion,
  getKpiByService,
  getKpiBySubproject,
  getKpiByProfessional,
  getKpiByCustomer,
  getKpiProfessionalResponse,
  getKpiCountries,
  exportKpiCsv,
  triggerKpiEmailReport,
} from "../../handlers/Admin/kpiDashboard";
import { listAuditLogs, getAuditLogStats, getAuditLogFilterOptions, exportAuditLogs } from "../../handlers/Admin/auditLogs";
import { adminAnonymizePreview, adminAnonymizeRecoveryList, adminAnonymizeUser } from "../../handlers/Admin/userAnonymize";
import { auditAdmin } from "../../middlewares/auditAdmin";
import {
  getMyAdminAccess,
  getAdminRoleAccess,
  updateAdminRoleAccess,
  inviteStaff,
  listStaff,
  resendStaffInvite,
  updateStaff,
} from "../../handlers/Admin/staffManagement";
import {
  attachResolvedAdminRole,
  enforceAdminRoutePermission,
} from "../../utils/adminRbac/middleware";

const adminRouter = Router();

const marketingAutoTranslateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.admin?._id || ipKeyGenerator(req.ip ?? 'unknown')),
  message: {
    success: false,
    msg: 'Too many auto-translate requests. Please wait a few minutes and try again.',
    code: 'RATE_LIMITED',
  },
});

// Dashboard "reset" writes (super only, enforced by the /platform-settings rule
// and again in the handlers). Same shape as the other admin mutation limiters.
const dashboardResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.admin?._id || ipKeyGenerator(req.ip ?? 'unknown')),
  message: {
    success: false,
    msg: 'Too many dashboard reset requests. Please wait a few minutes and try again.',
    code: 'RATE_LIMITED',
  },
});

const marketingTestSendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.admin?._id || ipKeyGenerator(req.ip ?? 'unknown')),
  message: {
    success: false,
    msg: 'Too many test emails. Please wait a few minutes and try again.',
    code: 'RATE_LIMITED',
  },
});

// All admin routes require authentication and admin role
adminRouter.use(requireAdmin);
adminRouter.use(attachResolvedAdminRole);
adminRouter.use(auditAdmin);
adminRouter.use(enforceAdminRoutePermission);

// Staff RBAC management (super only via staff.manage — except /access for any admin)
adminRouter.route('/access').get(getMyAdminAccess);
// Navigation badges: any admin may ask; the handler returns only the queue
// counts this admin's effective access can read (per-queue checks).
adminRouter.route('/navigation/badges').get(getAdminNavigationBadges);
adminRouter.route('/staff/permissions').get(getAdminRoleAccess).put(updateAdminRoleAccess);
adminRouter.route('/staff').get(listStaff).post(inviteStaff);
adminRouter.route('/staff/:staffId/resend-invite').post(resendStaffInvite);
adminRouter.route('/staff/:staffId').patch(updateStaff);

// Professional management routes (must be before :professionalId param routes)
adminRouter.route('/professionals/manage').get(listProfessionalManagement);
adminRouter.route('/professionals/manage/:professionalId').patch(updateProfessionalManagement);

// Professional approval routes
adminRouter.route('/professionals').get(getPendingProfessionals);
adminRouter.route('/professionals/:professionalId').get(getProfessionalDetails);
adminRouter.route('/professionals/:professionalId/approve').put(approveProfessional);
adminRouter.route('/professionals/:professionalId/reject').put(rejectProfessional);
adminRouter.route('/professionals/:professionalId/suspend').put(suspendProfessional);
adminRouter.route('/professionals/:professionalId/reactivate').put(reactivateProfessional);
adminRouter.route('/professionals/:professionalId/verify-id').put(verifyIdProof);
adminRouter.route('/professionals/:professionalId/id-changes').put(reviewIdChanges);
adminRouter.route('/stats/approvals').get(getApprovalStats);

// Loyalty system management routes
adminRouter.route('/loyalty/config').get(getLoyaltyConfig).put(updateLoyaltyConfig);
adminRouter.route('/loyalty/recalculate').post(recalculateCustomerTiers);
adminRouter.route('/loyalty/analytics').get(getLoyaltyAnalytics);

// Points system management routes
adminRouter.route('/points/config').get(getPointsConfig).put(updatePointsConfig);
adminRouter.route('/points/analytics').get(getPointsAnalytics);
adminRouter.route('/points/adjust').post(adjustUserPoints);

// Professional level management routes
adminRouter.route('/professional-levels/config').get(getProfessionalLevelConfig).put(updateProfessionalLevelConfig);
adminRouter.route('/professional-levels/recalculate').post(recalculateProfessionalLevels);
adminRouter.route('/customers/manage').get(listCustomerManagement);
adminRouter.route('/customers/manage/:customerId').patch(updateCustomerManagement);

// Referral system management routes
adminRouter.route('/referral/config').get(getReferralConfig);
adminRouter.route('/referral/config').put(updateReferralConfig);
adminRouter.route('/referral/analytics').get(getReferralAnalytics);
adminRouter.route('/referral/list').get(getReferralList);
adminRouter.route('/referral/:referralId/revoke').put(revokeReferral);

// Backlink rewards management routes
adminRouter.route('/backlinks/config').get(getBacklinkConfig).put(updateBacklinkConfig);
adminRouter.route('/backlinks/analytics').get(getBacklinkAnalytics);
adminRouter.route('/backlinks/list').get(listBacklinkSubmissions);
adminRouter.route('/backlinks/:id/approve').post(approveBacklink);
adminRouter.route('/backlinks/:id/reject').post(rejectBacklink);
adminRouter.route('/backlinks/:id/revoke').post(revokeBacklink);
adminRouter.route('/backlinks/:id/reprocess').post(reprocessBacklink);

// Service configuration management routes
adminRouter.route('/service-configurations').get(getAllServiceConfigurations);
adminRouter.route('/service-configurations').post(createServiceConfiguration);
adminRouter.route('/service-configurations/categories').get(getCategories);
adminRouter.route('/service-configurations/services/:category').get(getServicesByCategory);
adminRouter.route('/service-configurations/:id').get(getServiceConfigurationById);
adminRouter.route('/service-configurations/:id').put(updateServiceConfiguration);
adminRouter.route('/service-configurations/:id').delete(deleteServiceConfiguration);
adminRouter.route('/service-configurations/:id/toggle-active').patch(toggleServiceConfigurationActive);
adminRouter.route('/payments').get(getPayments);
adminRouter.route('/payments/:paymentId/capture').post(capturePayment);
adminRouter.route('/payments/:paymentId/invoice').post(generatePaymentInvoice);
adminRouter.route('/payments/:paymentId/credit-note').post(generatePaymentCreditNote);
adminRouter.route('/payments/:paymentId/manual-artifact').post(createManualPaymentArtifact);

// Review moderation routes
adminRouter.route('/reviews').get(getAdminReviews);
adminRouter.route('/reviews/hidden').get(getHiddenReviews);
adminRouter.route('/reviews/:bookingId/hide').put(hideReview);
adminRouter.route('/reviews/:bookingId/unhide').put(unhideReview);

// Dispute management routes
adminRouter.route('/disputes').get(getDisputes);
adminRouter.route('/disputes/analytics').get(getDisputeAnalytics);
adminRouter.route('/disputes/upload-attachment').post(adminFileUpload.array('files', 10), uploadDisputeResolutionAttachment);
adminRouter.route('/disputes/:bookingId').get(getDisputeDetails);
adminRouter.route('/disputes/:bookingId/resolve').post(resolveDispute);

// User deletion route (hard delete) and GDPR anonymization
adminRouter.route('/users/:userId').delete(deleteUser);
adminRouter.route('/users/anonymization/recovery').get(adminAnonymizeRecoveryList);
adminRouter.route('/users/:userId/anonymize/preview').get(adminAnonymizePreview);
adminRouter.route('/users/:userId/anonymize').put(adminAnonymizeUser);

// Favorites admin routes
adminRouter.route('/favorites/overview').get(getFavoritesOverview);
adminRouter.route('/favorites').get(listAllFavorites);
adminRouter.route('/favorites/:id').delete(deleteFavorite);

// Platform settings routes
adminRouter.route('/platform-settings').get(getPlatformSettings).put(updatePlatformSettings);
adminRouter.route('/platform-settings/support-chat').patch(updateSupportChatSetting);
adminRouter.route('/platform-settings/auto-conversion').patch(updateAutoConversionSetting);
adminRouter.route('/platform-settings/odoo-companies').get(getOdooCompanies);

// Super-admin "Reset dashboards": counting-since baselines for booking-flow dashboards
adminRouter.route('/platform-settings/dashboard-baselines').get(getDashboardBaselines);
adminRouter.route('/platform-settings/dashboard-baselines/reset-all').post(dashboardResetLimiter, resetAllDashboardBaselines);
adminRouter.route('/platform-settings/dashboard-baselines/:key/reset').post(dashboardResetLimiter, resetDashboardBaseline);
adminRouter.route('/platform-settings/dashboard-baselines/:key/undo').post(dashboardResetLimiter, undoDashboardBaseline);

// Site settings (social media links etc)
adminRouter.route('/site-settings').get(getAdminSiteSettings).put(updateAdminSiteSettings);

// Unified support inbox (tickets + meetings + historical MeetingRequest rows)
adminRouter.route('/support/items').get(adminListSupportItems);
adminRouter.route('/support/items/:kind/:id').get(adminGetSupportItem).patch(adminUpdateSupportItem);
adminRouter.route('/support/items/:kind/:id/notes').get(adminListSupportNotes).post(adminCreateSupportNote);
adminRouter.route('/support/items/:kind/:id/replies').post(adminReplySupportItem);
adminRouter.route('/support/items/:kind/:id/meeting').patch(adminUpdateSupportMeeting);
adminRouter.route('/support/availability').get(adminGetSupportAvailability);
// The signed-in admin's default meeting link (GET needs support read, PUT write).
adminRouter
  .route('/support/meeting-link-settings')
  .get(getSupportMeetingLinkSettings)
  .put(updateSupportMeetingLinkSettings);

// Legacy professional support management (kept for old clients)
adminRouter.route('/support/tickets').get(adminListTickets);
adminRouter.route('/support/tickets/:id').patch(adminUpdateTicket);
adminRouter.route('/support/meeting-requests').get(adminListMeetingRequests);
adminRouter.route('/support/meeting-requests/:id').patch(adminUpdateMeetingRequest);

// Discount code management routes
adminRouter.route('/discount-codes').get(listDiscountCodes).post(createDiscountCode);
adminRouter.route('/discount-codes/:id').get(getDiscountCode).patch(updateDiscountCode).delete(deleteDiscountCode);

// Site announcement / marketing promo surfaces
adminRouter.route('/site-announcements').get(listSiteAnnouncements).post(createSiteAnnouncement);
adminRouter.route('/site-announcements/:id/active').patch(setSiteAnnouncementActive);
adminRouter.route('/site-announcements/:id/translations').get(getSiteAnnouncementTranslations);
adminRouter.route('/site-announcements/:id/translations/run').post(runSiteAnnouncementTranslations);
adminRouter.route('/site-announcements/:id/translations/:locale').put(saveSiteAnnouncementTranslation);
adminRouter.route('/site-announcements/:id').get(getSiteAnnouncement).patch(updateSiteAnnouncement).delete(deleteSiteAnnouncement);

// Marketing email campaigns (Brevo)
adminRouter.route('/marketing-campaigns').get(listMarketingCampaigns).post(createMarketingCampaign);
adminRouter.route('/marketing-campaigns/preview-audience').post(previewMarketingAudience);
adminRouter.route('/marketing-campaigns/test-send').post(marketingTestSendLimiter, sendMarketingCampaignTestEmail);
adminRouter.route('/marketing-campaigns/templates').get(listMarketingTemplates);
adminRouter.route('/marketing-campaigns/auto-translate').post(marketingAutoTranslateLimiter, autoTranslateMarketingCampaign);
adminRouter.route('/marketing-campaigns/service-options').get(listMarketingServiceOptions);
adminRouter.route('/marketing-campaigns/:id/send').post(sendMarketingCampaignNow);
adminRouter.route('/marketing-campaigns/:id/duplicate').post(duplicateMarketingCampaign);
adminRouter.route('/marketing-campaigns/:id/stats').post(refreshMarketingCampaignStats);
adminRouter.route('/marketing-campaigns/:id').get(getMarketingCampaign).patch(updateMarketingCampaign).delete(deleteMarketingCampaign);
adminRouter.route('/marketing-subscribers').get(listMarketingSubscribers);
adminRouter.route('/marketing-subscribers/sync').post(syncMarketingSubscribers);

// Professional lead database and upload history
adminRouter.route('/marketing-leads').get(listMarketingLeads);
adminRouter.route('/marketing-leads/import').post(marketingLeadUpload.single('file'), importMarketingLeads);
adminRouter.route('/marketing-leads/:id').patch(updateMarketingLead).delete(deleteMarketingLead);
adminRouter.route('/marketing-lead-imports')
  .post(marketingLeadUpload.single('file'), importMarketingLeads)
  .get(listMarketingLeadImports);

// CMS management routes
adminRouter.route('/cms').get(listCmsContent).post(createCmsContent);
adminRouter.route('/cms/translation-backfill').get(getCmsTranslationOverview).post(runCmsTranslationBackfill);
adminRouter.route('/cms/faq-categories').get(listFaqCategories);
adminRouter.route('/cms/landing-slots').get(listCmsLandingSlots);
adminRouter.route('/cms/landing-slots/sync').post(syncCmsLandingSlots);
adminRouter.route('/cms/service-options').get(listCmsServiceOptions);
adminRouter.route('/cms/upload-image').post(cmsImageMulter.single('image'), uploadCmsImage);
adminRouter.route('/cms/preview/:type/:slug').get(getCmsPreviewBySlug);
adminRouter.route('/cms/:id').get(getCmsContentById).put(updateCmsContent).delete(deleteCmsContent);
adminRouter.route('/cms/:id/translate').post(translateCmsContent);
adminRouter.route('/cms/:id/translations').get(getCmsTranslationStatus);

// Catalogue + project text machine translation (translation memory)
adminRouter.route('/content-translations/status').get(getContentTranslationStatus);
adminRouter.route('/content-translations/backfill').post(runContentTranslationBackfill);
adminRouter.route('/content-translations').get(listContentTranslations);
adminRouter.route('/content-translations/:id').put(updateContentTranslation);

// Email logs
adminRouter.route('/email-logs').get(listEmailLogs);

// Audit logs
adminRouter.route('/audit-logs').get(listAuditLogs);
adminRouter.route('/audit-logs/stats').get(getAuditLogStats);
adminRouter.route('/audit-logs/actions').get(getAuditLogFilterOptions);
adminRouter.route('/audit-logs/export').get(exportAuditLogs);

// Cancellation requests
adminRouter.route('/cancellation-requests').get(listCancellationRequests);
adminRouter.route('/cancellation-requests/:id').get(getCancellationRequest);
adminRouter.route('/cancellation-requests/:id/approve').post(approveCancellationRequest);
adminRouter.route('/cancellation-requests/:id/deny').post(denyCancellationRequest);

// Booking detail (consolidated)
adminRouter.route('/bookings').get(listAdminBookings);
adminRouter.route('/bookings/:id/full').get(getAdminBookingDetail);
adminRouter.route('/bookings/:id/force-status').post(forceBookingStatus);

// Chat moderation
adminRouter.route('/chat-reports').get(listChatReports);
adminRouter.route('/chat-reports/:id').get(getChatReport);
adminRouter.route('/chat-reports/:id/resolve').post(resolveChatReport);
adminRouter.route('/conversations').get(adminListSupportConversations);
adminRouter.route('/conversations/unread-count').get(adminGetSupportUnreadCount);
adminRouter.route('/conversations/:id').get(adminGetConversation);
adminRouter.route('/conversations/:id/messages').get(adminGetConversationMessages);
adminRouter.route('/conversations/:id/reply').post(adminReplySupportChat);
adminRouter.route('/conversations/:id/close').post(adminCloseSupportChat);
adminRouter.route('/conversations/:id/participant').get(adminGetConversationParticipant);
adminRouter.route('/bookings/:bookingId/conversation').get(adminGetBookingConversation);
adminRouter.route('/chat/start-support').post(adminStartSupportChat);

// Manual maintenance check triggers (no background scheduler; call these on demand or via cron)
adminRouter.route('/run-warranty-checks').post(async (_req, res) => {
  try {
    const result = await runWarrantyClaimChecks();
    return res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Admin] Manual warranty check failed:', error);
    return res.status(500).json({ success: false, msg: 'Warranty check failed' });
  }
});

adminRouter.route('/run-rfq-checks').post(async (_req, res) => {
  try {
    const result = await runRfqDeadlineCheck();
    return res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Admin] Manual RFQ check failed:', error);
    return res.status(500).json({ success: false, msg: 'RFQ deadline check failed' });
  }
});

adminRouter.route('/run-dispute-sla-check').post(async (_req, res) => {
  try {
    const result = await runDisputeSlaCheck();
    return res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Admin] Manual dispute SLA check failed:', error);
    return res.status(500).json({ success: false, msg: 'Dispute SLA check failed' });
  }
});

adminRouter.route('/run-refund-sla-check').post(async (_req, res) => {
  try {
    const result = await runRefundNegotiationSlaCheck();
    return res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Admin] Manual refund SLA check failed:', error);
    return res.status(500).json({ success: false, msg: 'Refund SLA check failed' });
  }
});

adminRouter.route('/run-peppol-retry').post(async (_req, res) => {
  try {
    const result = await retryStuckPeppolDispatches();
    return res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Admin] Peppol retry failed:', error);
    return res.status(500).json({ success: false, msg: 'Peppol retry failed' });
  }
});

adminRouter.route('/run-notification-reminders').post(async (_req, res) => {
  try {
    const result = await runNotificationReminders();
    return res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Admin] Notification reminders failed:', error);
    return res.status(500).json({ success: false, msg: 'Notification reminders failed' });
  }
});

adminRouter.route('/run-completion-auto-accept').post(async (_req, res) => {
  try {
    const result = await runCompletionAutoAccept();
    return res.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Admin] Completion auto-accept failed:', error);
    return res.status(500).json({ success: false, msg: 'Completion auto-accept failed' });
  }
});

adminRouter.route('/run-referral-expiry').post(async (_req, res) => {
  try {
    const expired = await expirePendingReferrals();
    return res.json({ success: true, data: { expired } });
  } catch (error: any) {
    console.error('[Admin] Referral expiry failed:', error);
    return res.status(500).json({ success: false, msg: 'Referral expiry failed' });
  }
});

// Monthly KPI dashboard
adminRouter.route('/kpi/summary').get(getKpiSummary);
adminRouter.route('/kpi/countries').get(getKpiCountries);
adminRouter.route('/kpi/by-region').get(getKpiByRegion);
adminRouter.route('/kpi/by-service').get(getKpiByService);
adminRouter.route('/kpi/by-subproject').get(getKpiBySubproject);
adminRouter.route('/kpi/by-professional').get(getKpiByProfessional);
adminRouter.route('/kpi/by-customer').get(getKpiByCustomer);
adminRouter.route('/kpi/professional-response').get(getKpiProfessionalResponse);
adminRouter.route('/kpi/export').get(exportKpiCsv);
adminRouter.route('/kpi/email-report').post(triggerKpiEmailReport);

export default adminRouter;
