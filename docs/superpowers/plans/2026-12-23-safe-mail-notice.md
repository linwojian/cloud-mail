# Safe Cloud Mail security notices implementation plan
Goal: Generate metadata-free reminders for the owner's Apple security mail after successful storage.
Architecture: A pure classification/configuration helper creates a fixed payload and safely calls one injected outbound transport. The receiver schedules the isolated helper; the configured Gmail subscription handles notification.
Constraints: Off by default; no credentials, original subject, recipient, body, or link in notice. No database changes or original relay changes.
- [ ] Add tests for disabled, spoof-like domain, non-owner, unrelated mail, redaction and failure; run red.
- [ ] Implement helper and run tests green.
- [ ] Wire after storage; update existing mail-delivery test harness and test stored-before-notice behavior.
- [ ] Run offline regression suites and verify branch changes before sharing.
