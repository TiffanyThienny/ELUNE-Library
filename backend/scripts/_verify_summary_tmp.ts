// Independent audit of the saved full-book summary of a book (no AI request).
import { prisma } from '../src/config/prisma';
import { aiService } from '../src/services/ai.service';
import { checkSummaryGrounding, contentWords } from '../src/services/summary-grounding';
import { summaryDisplayText } from '../src/services/narration.service';

const id = process.argv[2] || 'cmwwuqp8d0001aw8o0ht0xcrv';
const CIT = /\((?:p|pp)\.\s*([\d,\s–-]+)\)/g;
(async () => {
  const saved: any = await aiService.getSavedBookSummary(id); // = what GET /api/ai/summary/book/:id returns on reopening
  if (!saved) { console.log('NO SAVED SUMMARY'); process.exit(1); }
  const book: any = await prisma.book.findUnique({ where: { id }, include: { chapters: { include: { contentBlocks: { select: { pageNumber: true, text: true } } } } } });
  const pageTexts = new Map<number, string>();
  for (const c of book.chapters) for (const b of c.contentBlocks) if (b.text?.trim()) pageTexts.set(b.pageNumber, `${pageTexts.get(b.pageNumber) || ''} ${b.text}`);
  const empty = new Set((await prisma.bookPage.findMany({ where: { bookId: id, status: 'EMPTY' }, select: { pageNumber: true } })).map((p) => p.pageNumber));

  console.log(`summary ${saved.summaryId} saved ${saved.savedAt} model ${saved.model} input ${saved.input}`);
  const sections: [string, number][] = [
    ['Book overview', saved.quickOverview?.trim() ? 1 : 0],
    ['Chapter-by-chapter', saved.chapters?.length || 0],
    ['Key concepts', saved.importantConcepts?.length || 0],
    ['Important details/examples', saved.importantDetails?.length || 0],
    ['Key takeaways', saved.keyTakeaways?.length || 0],
    ['Conclusion', saved.conclusion?.trim() ? 1 : 0],
  ];
  console.log('SECTIONS', sections.map(([n, k]) => `${n}: ${k}`).join(' | '), sections.every(([, k]) => k > 0) ? '=> ALL SIX FILLED' : '=> MISSING SECTION');

  // Every page reference must be a real page of the PDF that has text.
  const all = JSON.stringify(saved.chapters) + saved.quickOverview + JSON.stringify(saved.importantConcepts) + JSON.stringify(saved.importantDetails) + JSON.stringify(saved.keyTakeaways) + saved.conclusion;
  const cited = new Set<number>();
  for (const m of all.matchAll(CIT)) for (const n of m[1].split(/[,\s]+/).map(Number).filter(Boolean)) cited.add(n);
  const bad = [...cited].filter((n) => n < 1 || n > book.totalPages || !pageTexts.has(n));
  console.log(`CITATIONS ${cited.size} distinct pages (${Math.min(...cited)}-${Math.max(...cited)}), invalid/blank: ${bad.length ? bad.join(',') : 'none'}`);

  // Each section: statements vs the text of the pages they cite (same distinctive-word test as the gate).
  const g = checkSummaryGrounding(saved, { pageTexts, totalPages: book.totalPages, title: book.title, author: book.author });
  console.log(`GROUNDING re-check: ${g.ok ? 'PASS' : 'FAIL ' + g.reason} method ${g.report.method}; supported ${g.report.supportedCitedSentences}/${g.report.citedSentences}; words in book ${Math.round(g.report.wordRatio * 100)}%`);
  for (const [name, items] of [['details', saved.importantDetails], ['takeaways', saved.keyTakeaways], ['conclusion', [saved.conclusion]]] as [string, string[]][]) {
    const r = checkSummaryGrounding({ quickOverview: 'x', mainIdeas: items, importantConcepts: [], keyTakeaways: [] } as any, { pageTexts, totalPages: 0, title: book.title, author: book.author });
    console.log(`  ${name}: ${r.report.supportedCitedSentences}/${r.report.citedSentences} cited statements match their pages`);
  }
  // Spot checks: three details with the words they share with the cited page.
  for (const d of (saved.importantDetails || []).slice(0, 3)) {
    const pages = [...d.matchAll(CIT)].flatMap((m: any) => m[1].split(/[,\s]+/).map(Number).filter(Boolean));
    const words = [...new Set(contentWords(d))];
    const near = new Set(pages.flatMap((p: number) => [p - 1, p, p + 1]).flatMap((p: number) => contentWords(pageTexts.get(p) || '')));
    console.log(`  SPOT "${d.slice(0, 110)}..." -> shared words on cited pages: ${words.filter((w) => near.has(w)).slice(0, 8).join(', ')}`);
  }
  const display = summaryDisplayText(saved)!;
  console.log(`DISPLAY text ${display.length} chars; starts "${display.slice(0, 60).replace(/\n/g, ' / ')}"`);
  await prisma.$disconnect();
})();
