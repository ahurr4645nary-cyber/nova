import express from 'express';
import helmet from 'helmet';
import compression from 'compression';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, CLIENT_DIR, IS_PROD, PORT, UPLOAD_DIR } from './env.js';
import { migrate, seedSettings, db, getSetting, logError, publicSettings } from './db.js';
import { attachUser } from './auth.js';
import { ApiError } from './util.js';
import { authRouter } from './routes/auth.js';
import { chatRouter } from './routes/chat.js';
import { projectsRouter, previewRouter } from './routes/projects.js';
import { adminRouter } from './routes/admin.js';
import { githubRouter } from './routes/github.js';
import { adminUpgradeRouter, platformUpgradeRouter, agentRouter } from './routes/upgrades.js';
import { uploadsRouter } from './routes/uploads.js';
import { oauthRouter, oauthAvailability } from './oauth.js';
import { availability } from './aiState.js';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
migrate();
seedSettings();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }),
);
app.use(compression());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '256kb' }));
app.use(attachUser);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get('/api/bootstrap', (req, res) => {
  const settings = publicSettings();
  res.json({
    settings,
    platform: {
      name: settings.platformName,
      logoUrl: settings.logoUrl,
      defaultTheme: settings.defaultTheme,
      registrationEnabled: settings.registrationEnabled,
      maxUploadMb: settings.maxUploadMb,
    },
    oauth: oauthAvailability(),
    user: req.user ?? null,
  });
});

app.use('/api/preview', previewRouter);
app.use('/api/auth', authRouter);
app.use('/api', oauthRouter);
app.use('/api', chatRouter);
app.use('/api', projectsRouter);
app.use('/api/local-agent', agentRouter);
app.use('/api/admin', adminRouter);
app.use('/api/admin', adminUpgradeRouter);
app.use('/api', platformUpgradeRouter);
app.use('/api', githubRouter);
app.use('/api', uploadsRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Endpoint not found', code: 'not_found' });
});

// Static client assets (production build) with long-lived caching for hashed files.
if (fs.existsSync(CLIENT_DIR)) {
  app.use(
    '/assets',
    express.static(path.join(CLIENT_DIR, 'assets'), { immutable: true, maxAge: '1y', fallthrough: true }),
  );
  app.use(express.static(CLIENT_DIR, { index: false, maxAge: '1h' }));
  // Express 5 wildcard: '/{*splat}' matches the root path as well as nested routes,
  // so a hard refresh on any client route returns the SPA shell.
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api/')) {
      next();
      return;
    }
    res.sendFile(path.join(CLIENT_DIR, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res
      .status(200)
      .type('text/plain')
      .send('NOVA AI STUDIO API is running. Build the client with `npm run build` to serve the web interface.');
  });
}

app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unexpected server error';
  const status = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 500;
  if (status >= 500) logError('server.error', message, { path: req.path }, req.user?.id ?? null);
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: status >= 500 ? 'Unexpected server error' : message, code: 'server_error' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  const enabledModels = availability(null).counts.availableModels;
  console.log(
    `[nova] listening on 0.0.0.0:${PORT} (${IS_PROD ? 'production' : 'development'}) · platform="${getSetting('platform_name', 'NOVA AI STUDIO 2.0')}" · enabled models=${enabledModels}`,
  );
});

function shutdown(signal: string) {
  console.log(`[nova] ${signal} received, closing server`);
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
