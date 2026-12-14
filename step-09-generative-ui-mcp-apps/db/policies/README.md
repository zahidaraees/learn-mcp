# Sample sales policies (step 08)

Two companies' policies, loaded by `npm run embed -- --org <organization-id> --set company-a` (or `company-b`).
They differ on purpose: company A's salespeople may discount up to 10 percent, company B's up to 15 percent,
so the same question asked by each company must get that company's own rule.

Format: a `# Title` line, then one numbered rule per passage. The rule's number is its citation line, so
don't renumber rules casually: `evals/retrieval.json` expects each answer at a document and line.
The file name (without `.md`) is the document ID used in citations.
