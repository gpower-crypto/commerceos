# CommerceOS web application

The default Vite entry (`index.html`, `src/live.tsx`) is the real API-backed operations console, including the optional controlled AI panel. Use the root [README](../../README.md) to start the full local review runtime with simulated external identities/providers and real PostgreSQL. Build from the root with `node scripts/local-build.mjs`.

The historic fixture-only `preview.html` entry is retained for visual reference, not production or acceptance. Do not deploy it. Actual API authorization and financial correctness are tested in the integrated suite; no frontend-simulated transaction is release evidence.
