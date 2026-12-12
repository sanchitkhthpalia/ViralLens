# Evaluation documents

All are public, downloaded on 2026-12-11 from the publisher's own site. US federal government works
are in the public domain.

| File | Role in the eval | Source |
|---|---|---|
| `nist-sp800-63b-4.pdf` | Policy (normative "shall" rules) | NIST SP 800-63B-4, Digital Identity Guidelines: Authentication. https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-63B-4.pdf |
| `fed-financials-2023.pdf` | Financial report with tables | Federal Reserve Banks Combined Financial Statements 2023. https://www.federalreserve.gov/aboutthefed/files/combinedfinstmt2023.pdf |
| `cdc-vaccine-storage-toolkit.pdf` | Manual | CDC Vaccine Storage and Handling Toolkit (March 2024). https://www.cdc.gov/vaccines/hcp/downloads/storage-handling-toolkit.pdf |
| `csf-1.1.pdf` | Version 1 | NIST Cybersecurity Framework 1.1 (2018). https://doi.org/10.6028/NIST.CSWP.04162018 |
| `csf-2.0.pdf` | Version 2 of the same document | NIST Cybersecurity Framework 2.0 (2024). https://doi.org/10.6028/NIST.CSWP.29 |

Tried and not used: the GDPR from EUR-Lex, OPM's 2025 telework guide, HHS's HIPAA Privacy Rule
summary and an FTC guide. Those sites refuse automated downloads.

Made here: `scanned-cdc-temperatures.pdf`, page 13 of the CDC toolkit rendered at 150 DPI,
greyed and tilted half a degree, saved as an image with no text layer so the worker has to OCR it.
Rebuild it with `npx tsx eval/fixtures/generate-scanned.ts`. The injection fixture the eval also
uploads is `eval/fixtures/injection.pdf`, written by `eval/fixtures/generate-injection.ts`.
