# Optional owner security notices
This is a notification-only feature, disabled until all three Worker environment variables are configured:
- SECURITY_NOTICE_DOMAIN: the receiving domain that the owner administers.
- SECURITY_NOTICE_FROM: a verified outbound sender address.
- SECURITY_NOTICE_TO: a private notification mailbox belonging to the owner.
The Worker uses the existing Cloudflare Email Service binding if present, otherwise the corresponding configured Resend sender domain. No new database tables or API keys are required. Apple-related security subjects are matched locally. Notifications contain a fixed subject ([Cloud Mail] Apple security notice) and a fixed body, never the original address, subject, content, code, or links. The owner must open the authenticated Cloud Mail inbox and decide what action to take. An existing non-owner mailbox is excluded; the explicitly selected domain's unassigned catch-all is included. This is not sender authentication; an alert is only a prompt to inspect the original message. The original delivery and forwarding paths are left unchanged. Removing any of the three variables disables notices.
