import { commissionVisibility } from './middlewares/commissionVisibility';
import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

import express, { Express, Request, Response} from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import errorHandler from './handlers/error';
import { localizeApiResponses } from './i18n/middleware';
import { signProfileImages } from "./middlewares/signProfileImages";
import { isTrustedOrigin, rejectUntrustedCookieWrites } from './middlewares/trustedOrigins';
import connectDB from './config/db';
import { recoverStuckVerifyingSubmissions } from './utils/backlink/verifySubmission';
import authRouter from './routes/Auth';
import userRouter from './routes/User';
import adminRouter from './routes/Admin';
import projectRouter from './routes/Project';
import publicRouter from './routes/Public';
import meetingRouter from './routes/Meeting';
import serviceCategoryRouter from './routes/ServiceCategory';
import professionalRouter from './routes/Professional';
import professionalPaymentRouter from './routes/ProfessionalPayment';
import searchRouter from './routes/Search';
import bookingRouter from './routes/Booking';
import quotationRouter from './routes/Quotation';
import stripeRouter from './routes/Stripe';
import chatRouter from './routes/Chat';
import warrantyClaimRouter from './routes/WarrantyClaim';
import favoritesRouter from './routes/Favorites';
import supportRouter from './routes/Support';
import tutorialVideosRouter from './routes/TutorialVideos';
import uploadsRouter from './routes/Uploads';
import { waitUntil } from '@vercel/functions';
import { runRenovationIntakeStartSweep, sweepIntakeStartsOnRequest } from './utils/renovationIntakeStart';

const app: Express = express();

// Vercel (and similar hosts) terminate TLS and forward the real client IP in
// X-Forwarded-For. Trust one proxy hop so req.ip / express-rate-limit key on
// the client, not the edge. Use `1` (not `true`) to avoid permissive trust.
app.set('trust proxy', 1);

// Cached responses must differ per website, also when no CORS headers are sent.
app.use((_req: Request, res: Response, next) => {
  res.vary('Origin');
  next();
});
// Browsers may read responses only on our own website (FRONTEND_URL + ALLOWED_ORIGINS).
app.use(cors({
  origin: (origin, callback) => callback(null, Boolean(origin && isTrustedOrigin(origin))),
  credentials: true, // Allow cookies
}));

// User-facing messages follow the client's Accept-Language (en/nl/fr); bodies
// without a supported language keep the English copy. Mounted before the body
// parsers so their errors (invalid JSON, too large) are localized as well.
app.use(localizeApiResponses);

app.use('/api/stripe/webhooks', express.raw({ type: 'application/json' }));

// Body and cookie parsers
// Project-copy requests contain only bounded text and must stay far below the
// legacy draft limit, which still needs room for existing base64 media drafts.
app.use('/api/projects/generate-copy', express.json({ limit: '16kb' }));
// Project drafts still embed media as data URLs, so keep the legacy-compatible
// ceiling until that flow is migrated to direct object-storage uploads.
const BODY_LIMIT = process.env.REQUEST_BODY_LIMIT || '50mb';
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.urlencoded({ limit: BODY_LIMIT, extended: true }));
app.use(cookieParser());
app.use('/api', rejectUntrustedCookieWrites);

// Health check and root routes
app.get('/', (req: Request, res: Response) => {
  res.json({
    message: 'Fixtract API Server is running',
    status: 'Up',
    version: '1.0.0',
  });
});

app.get('/health', (req: Request, res: Response) => {
  res.status(200).json({ status: "UP" });
});

// API routes
// Uploaded profile pictures live in the private bucket: sign them in every
// JSON response (FT4-4.2). The database keeps the stable object URL.
// Renovation intakes that started: the professional's quotation request is
// sent on the next API request (at most once a minute per instance), since
// serverless keeps no timer running (see utils/renovationIntakeStart).
app.use('/api', (req: Request, _res: Response, next) => {
  // The scheduled address runs the check itself and reports its errors.
  const sweep = req.path === '/public/cron/renovation-intakes' ? null : sweepIntakeStartsOnRequest();
  if (sweep) waitUntil(sweep);
  next();
});
app.use('/api', signProfileImages);
app.use('/api', commissionVisibility);
app.use('/api/public', publicRouter);
app.use('/api/auth', authRouter);
app.use('/api/user', userRouter);
app.use('/api/admin', adminRouter);
app.use('/api/projects', projectRouter);
app.use('/api/meetings', meetingRouter);
app.use('/api/service-categories', serviceCategoryRouter);
app.use('/api/professionals', professionalRouter);
app.use('/api/search', searchRouter);
app.use('/api/bookings', bookingRouter);
app.use('/api/quotations', quotationRouter);
app.use('/api/stripe', stripeRouter);
app.use('/api/professional', professionalPaymentRouter);
app.use('/api/chat', chatRouter);
app.use('/api/warranty-claims', warrantyClaimRouter);
app.use('/api/favorites', favoritesRouter);
app.use('/api/support', supportRouter);
app.use('/api/tutorial-videos', tutorialVideosRouter);
app.use('/api/uploads', uploadsRouter);

// Unknown API routes must return JSON, not Express' HTML 404 page.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    msg: 'The requested resource could not be found.',
    message: 'The requested resource could not be found.',
    code: 'NOT_FOUND',
  });
});

// Error handler (must be last)
app.use(errorHandler);

// Traditional server: connect once at startup, then listen
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 4000;
const STUCK_VERIFY_SWEEP_MS = 10 * 60 * 1000;
const INTAKE_START_SWEEP_MS = 5 * 60 * 1000;

connectDB()
  .then(async () => {
    try {
      await recoverStuckVerifyingSubmissions();
    } catch (error) {
      console.error('Initial stuck verification recovery failed:', error);
    }
    const sweepTimer = setInterval(() => {
      void recoverStuckVerifyingSubmissions().catch((error) => {
        console.error('Stuck verification sweep failed:', error);
      });
    }, STUCK_VERIFY_SWEEP_MS);
    sweepTimer.unref();
    // Renovation intakes: quotation request at the intake start.
    const intakeStartTimer = setInterval(() => {
      void runRenovationIntakeStartSweep().catch((error) => {
        console.error('Renovation intake start sweep failed:', error);
      });
    }, INTAKE_START_SWEEP_MS);
    intakeStartTimer.unref();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 Server running on port ${PORT}`);
    });
  })
  .catch((error) => {
    console.error('Failed to connect to MongoDB at startup:', error);
    process.exit(1);
  });

export default app;
