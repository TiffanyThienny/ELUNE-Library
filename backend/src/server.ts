import { createApp } from './app';
import { ENV } from './config/env';
import { ocrService } from './services/ocr.service';
import { aiService } from './services/ai.service';
import { prisma } from './config/prisma';

const app = createApp();

async function startServer() {
  try {
    // Verify database connection
    await prisma.$connect();
    // Report the real target (host, port, database) - never the credentials.
    const target = (() => {
      try {
        const u = new URL(process.env.DATABASE_URL || '');
        return `${u.pathname.replace(/^\//, '')} on ${u.hostname}:${u.port || 5432}`;
      } catch {
        return 'unknown target';
      }
    })();
    console.log(`Successfully connected to PostgreSQL database (${target}).`);
    // Release books left in PROCESSING by an interrupted OCR job (their pages resume on the next start).
    const released = await ocrService.recoverInterrupted();
    if (released) console.log(`[OCR] Released ${released} book(s) left in PROCESSING by an interrupted job.`);
    // Summary jobs that were running when the backend stopped: FAILED (JOB_INTERRUPTED), Gemini files deleted.
    const interrupted = await aiService.recoverInterruptedSummaryJobs();
    if (interrupted) console.log(`[AI JOB] Marked ${interrupted} summary job(s) interrupted by the restart as FAILED.`);

    const server = app.listen(ENV.PORT, () => {
      console.log(`
  🌙 Elunè Backend API is running!
  -----------------------------------------------
  • Local Server:      http://localhost:${ENV.PORT}
  • Health Check:      http://localhost:${ENV.PORT}/api/health
  • Environment:       ${ENV.NODE_ENV}
  • Frontend Origin:   ${ENV.FRONTEND_URL}
  -----------------------------------------------
      `);
    });

    // Graceful shutdown
    const shutdown = async () => {
      console.log('\nGracefully shutting down Elunè server...');
      server.close(async () => {
        await prisma.$disconnect();
        console.log('Database connection closed. Goodbye.');
        process.exit(0);
      });
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (error) {
    console.error('Failed to start Elunè server:', error);
    process.exit(1);
  }
}

startServer();
