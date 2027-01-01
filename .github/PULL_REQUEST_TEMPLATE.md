## Summary

<!-- Briefly describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix
- [ ] New feature / Stage item
- [ ] Agent adapter
- [ ] Documentation / Governance
- [ ] Refactor / Cleanup

## Checklist

- [ ] Keeps **zero runtime dependencies** in `session-shuttle/package.json`
- [ ] `node test/smoke.mjs` runs in `session-shuttle/` and outputs `SMOKE PASS`
- [ ] External commands use `execFileSync` argument arrays (no shell interpolation)
- [ ] No private keys, passphrases, or plaintext session data added to logs/history/responses
- [ ] Docs (`README.md`, `docs/`, `CHANGELOG.md`) updated where applicable
