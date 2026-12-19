import { previewCustomerPrices } from '../../handlers/Public/customerPrices';
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { getGoogleMapsConfig, validateAddress } from "../../handlers/User/googleMaps";
import { validateVAT } from "../../handlers/User/validateVat";
import {
  getProjectAvailableSlots,
  getProjectIntakeSlots,
  getPublishedProject,
  getProjectScheduleProposals,
  getProjectScheduleWindow,
  getProjectTeamAvailability,
  getProjectWorkingHours,
} from "../../handlers/Project";
import { getProfessionalReviews, getProjectReviews } from "../../handlers/Booking/reviews";
import { validateReferralCodePublic } from "../../handlers/User/referralManagement";
import {
  getPublicProfessionalFavoriteCount,
  getPublicProjectFavoriteCount,
} from "../../handlers/Favorites";
import {
  listPublicCmsContent,
  getPublicCmsContentBySlug,
  listPublicFaq,
  listCmsSitemapEntries,
  listPublicPolicyLinks,
} from "../../handlers/Public/cms";
import { getPublicSiteSettings } from "../../handlers/Public/siteSettings";
import { listPublicSitemapEntities } from "../../handlers/Public/sitemapEntities";
import { getPublicProfessionalProfile } from "../../handlers/Public/professionalProfile";
import { getPublicAutoConversion } from "../../handlers/Public/autoConversion";
import { getPublicExchangeRates } from "../../handlers/Public/exchangeRates";
import {
  listPublicSiteAnnouncements,
  recordSiteAnnouncementEvent,
} from "../../handlers/Public/siteAnnouncements";
import {
  getPublicLoyaltyTiers,
  getPublicProfessionalLevels,
} from "../../handlers/Public/levelTiers";
import { unsubscribeMarketing } from "../../handlers/Public/marketingUnsubscribe";
import { getMarketingLanguages } from "../../handlers/Public/marketingLanguages";
import { recordProfessionalView } from "../../handlers/Public/profileView";
import { recordServiceView } from "../../handlers/Public/serviceView";
import {
  runNotificationRemindersCron,
  runPeppolRetryCron,
  runSupportCalendarRetryCron,
  runRenovationIntakeStartCron,
  runKpiMonthlyReportCron,
  runMarketingCampaignsCron,
} from "../../handlers/Public/cron";
import { optionalProtect } from "../../middlewares/auth";

// Public routes - accessible without authentication
const publicRouter = Router();

const PUBLIC_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
/** Per-IP budget shared by the booking calendar and other low-volume public reads. */
export const SCHEDULING_RATE_LIMIT = 60;
/**
 * Marketing announcements get their own per-IP budgets, so that ordinary browsing
 * (one listing call plus up to a few counter events per page view) can never
 * exhaust the booking calendar budget above, and vice versa. Each budget still
 * caps how far one IP can inflate counters or scrape listings.
 */
export const ANNOUNCEMENT_LIST_RATE_LIMIT = 300;
export const ANNOUNCEMENT_EVENT_RATE_LIMIT = 600;
/** Per-IP budget for public customer price lookups (see handlers/Public/customerPrices). */
export const PRICE_PREVIEW_RATE_LIMIT = 600;

export const createPublicRateLimiter = (limit: number) =>
  rateLimit({
    windowMs: PUBLIC_RATE_LIMIT_WINDOW_MS,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      msg: 'Too many requests. Please wait a few minutes and try again.',
      code: 'RATE_LIMITED',
    },
  });

const schedulingRateLimiter = createPublicRateLimiter(SCHEDULING_RATE_LIMIT);
const announcementListRateLimiter = createPublicRateLimiter(ANNOUNCEMENT_LIST_RATE_LIMIT);
const pricePreviewRateLimiter = createPublicRateLimiter(PRICE_PREVIEW_RATE_LIMIT);
const announcementEventRateLimiter = createPublicRateLimiter(ANNOUNCEMENT_EVENT_RATE_LIMIT);
/**
 * Sitemap entity pages are read by the frontend server (one shared egress IP), so they
 * get their own budget and never draw from the booking calendar budget.
 */
export const SITEMAP_ENTITY_RATE_LIMIT = 120;
const sitemapEntityRateLimiter = createPublicRateLimiter(SITEMAP_ENTITY_RATE_LIMIT);
/**
 * Public entity records (the professional profile) that the frontend server renders
 * into SEO HTML. All of those requests come from one egress IP, so this budget is
 * much higher than the per-visitor budgets, but it is still capped. It is separate
 * from the booking calendar and review budgets, and it trusts no client header.
 */
export const PUBLIC_ENTITY_READ_RATE_LIMIT = 1000;
const publicEntityReadRateLimiter = createPublicRateLimiter(PUBLIC_ENTITY_READ_RATE_LIMIT);

// Google Maps configuration (public endpoint)
publicRouter.route("/google-maps-config").get(getGoogleMapsConfig);

// Address validation (public endpoint for signup)
publicRouter.route("/validate-address").post(validateAddress);

// VAT validation (public endpoint for signup)
publicRouter.route("/vat/validate").post(validateVAT);

// Project viewing (public endpoint for customers to view projects)
publicRouter.route("/projects/:id").get(optionalProtect, getPublishedProject);

// Customer price lookup: entity-keyed (project, package, usage, options). Rate limited by PRICE_PREVIEW_RATE_LIMIT.
// Each call reads the platform commission setting, which is not cached (see handlers/Public/customerPrices).
publicRouter.route("/customer-prices").post(pricePreviewRateLimiter, previewCustomerPrices);

// Team availability (public endpoint for booking calendar)
publicRouter
  .route("/projects/:id/availability")
  .get(schedulingRateLimiter, getProjectTeamAvailability);
publicRouter
  .route("/projects/:id/working-hours")
  .get(schedulingRateLimiter, getProjectWorkingHours);
publicRouter
  .route("/projects/:id/schedule-proposals")
  .get(schedulingRateLimiter, getProjectScheduleProposals);
publicRouter
  .route("/projects/:id/schedule-window")
  .get(schedulingRateLimiter, getProjectScheduleWindow);
publicRouter
  .route("/projects/:id/available-slots")
  .get(schedulingRateLimiter, getProjectAvailableSlots);
// Renovation RFQ: intake slots of the whole intake team
publicRouter
  .route("/projects/:id/intake-slots")
  .get(schedulingRateLimiter, getProjectIntakeSlots);

// Referral code validation (public endpoint for signup)
publicRouter.route("/referral/validate/:code").get(schedulingRateLimiter, validateReferralCodePublic);

// Professional profile record (public, used by the frontend server for SEO HTML)
publicRouter
  .route("/professionals/:id")
  .get(publicEntityReadRateLimiter, getPublicProfessionalProfile);

// Professional profile and reviews (public)
publicRouter
  .route("/professionals/:professionalId/reviews")
  .get(schedulingRateLimiter, getProfessionalReviews);

// Project-specific reviews (public)
publicRouter
  .route("/projects/:projectId/reviews")
  .get(schedulingRateLimiter, getProjectReviews);

// Profile view tracking (public, rate-limited, dedup per visitor/day)
publicRouter
  .route("/professionals/:id/view")
  .post(schedulingRateLimiter, optionalProtect, recordProfessionalView);

// Service-page view tracking (public, rate-limited, dedup per visitor/day)
publicRouter
  .route("/services/:serviceId/view")
  .post(schedulingRateLimiter, optionalProtect, recordServiceView);

// Public favorite counts (social proof)
publicRouter
  .route("/professionals/:id/favorites-count")
  .get(schedulingRateLimiter, getPublicProfessionalFavoriteCount);
publicRouter
  .route("/projects/:id/favorites-count")
  .get(schedulingRateLimiter, getPublicProjectFavoriteCount);

// Public site settings (social links etc)
publicRouter.route("/site-settings").get(getPublicSiteSettings);

// Auto-conversion roll-out countries + default country (frontend middleware)
publicRouter.route("/auto-conversion").get(getPublicAutoConversion);

// ECB EUR-based daily exchange rates (cached in memory + Mongo snapshot)
publicRouter.route("/exchange-rates").get(getPublicExchangeRates);

// Marketing site announcements (top bar / modal / exit-intent)
publicRouter.route("/site-announcements").get(announcementListRateLimiter, listPublicSiteAnnouncements);
publicRouter
  .route("/site-announcements/:id/event")
  .post(announcementEventRateLimiter, recordSiteAnnouncementEvent);

// Tier/level tag colours (public, display-safe fields only)
publicRouter
  .route("/loyalty-tiers")
  .get(schedulingRateLimiter, getPublicLoyaltyTiers);
publicRouter
  .route("/professional-levels")
  .get(schedulingRateLimiter, getPublicProfessionalLevels);

// CMS public endpoints
publicRouter.route("/cms/sitemap").get(listCmsSitemapEntries);

// Public sitemap entities (published projects and approved professionals): id + updatedAt only
publicRouter.route("/sitemap/entities").get(sitemapEntityRateLimiter, listPublicSitemapEntities);
publicRouter.route("/cms/faq").get(listPublicFaq);
publicRouter.route("/cms/policy-links").get(listPublicPolicyLinks);
publicRouter.route("/cms/:type").get(listPublicCmsContent);
publicRouter.route("/cms/:type/:slug").get(getPublicCmsContentBySlug);

// Marketing unsubscribe (public) — GET preview/verify only; POST mutates
publicRouter
  .route("/marketing/unsubscribe")
  .get(schedulingRateLimiter, unsubscribeMarketing)
  .post(schedulingRateLimiter, unsubscribeMarketing);
publicRouter.route("/marketing/languages").get(schedulingRateLimiter, getMarketingLanguages);

// Cron entrypoints (secured via CRON_SECRET bearer token)
publicRouter.route("/cron/notification-reminders").get(runNotificationRemindersCron);
publicRouter.route("/cron/notification-reminders").post(runNotificationRemindersCron);
publicRouter.route("/cron/peppol-retry").get(runPeppolRetryCron);
publicRouter.route("/cron/peppol-retry").post(runPeppolRetryCron);
publicRouter.route("/cron/renovation-intakes").get(runRenovationIntakeStartCron);
publicRouter.route("/cron/renovation-intakes").post(runRenovationIntakeStartCron);
publicRouter.route("/cron/support-calendar-retry").get(runSupportCalendarRetryCron);
publicRouter.route("/cron/support-calendar-retry").post(runSupportCalendarRetryCron);
publicRouter.route("/cron/kpi-monthly-report").get(runKpiMonthlyReportCron);
publicRouter.route("/cron/kpi-monthly-report").post(runKpiMonthlyReportCron);
// Manual entrypoint — not a separate Vercel cron (Hobby limit = 1; piggybacked daily)
publicRouter.route("/cron/marketing-campaigns").get(runMarketingCampaignsCron);
publicRouter.route("/cron/marketing-campaigns").post(runMarketingCampaignsCron);

export default publicRouter;
