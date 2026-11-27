// ONE real-Gemini full-book summary job for book "fs" as its owner (same code path as POST /api/ai/summarize/book).
import { prisma } from '../src/config/prisma';
import { aiService } from '../src/services/ai.service';
(async () => {
  const id = 'cmwwuqp8d0001aw8o0ht0xcrv';
  const book: any = await prisma.book.findUnique({ where: { id }, select: { uploadedBy: true } });
  const t0 = Date.now();
  try {
    const r: any = await aiService.requestBookSummary(id, book.uploadedBy, true, 40 * 60 * 1000);
    console.log(`RESULT ${r.state} in ${Math.round((Date.now() - t0) / 1000)} s; summary ${r.summary?.summaryId}; input ${r.summary?.input}`);
  } catch (e: any) {
    console.log(`FAILED ${e.code}: ${e.message}`);
  }
  const j: any = await prisma.summaryJob.findFirst({ where: { bookId: id }, orderBy: { startedAt: 'desc' } });
  console.log('JOB', j.status, j.errorCode || '', JSON.stringify(j.diagnostics.stages.map((x: any) => `${x.stage}:${Math.round((x.ms || 0) / 1000)}s`)));
  console.log(j.diagnostics.notes.join('\n'));
  await prisma.$disconnect();
  process.exit(0);
})();
