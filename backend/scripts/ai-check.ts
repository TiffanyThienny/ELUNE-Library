/**
 * Command-line Gemini connectivity check (backend environment only).
 * Usage (from backend/): npm run ai:check            key + model availability
 *                        npm run ai:check -- --generate   also one tiny real request
 * Never prints the API key.
 */
import { runGeminiDiagnostics, redactKeys } from '../src/services/gemini.util';

(async () => {
  const report = await runGeminiDiagnostics({ generate: process.argv.includes('--generate') });
  console.log(`Gemini text model: ${report.model}   speech model: ${report.ttsModel}`);
  for (const c of report.checks) {
    console.log(`  ${c.ok ? 'OK  ' : 'FAIL'} ${c.name}${c.code ? ` [${c.code}]` : ''}: ${redactKeys(c.detail)}${c.ms !== undefined ? ` (${c.ms} ms)` : ''}`);
  }
  console.log(report.ok ? 'Result: Gemini is available.' : 'Result: Gemini is NOT fully available.');
  process.exitCode = report.ok ? 0 : 1;
})();
