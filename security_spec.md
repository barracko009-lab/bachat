# BACHAT Security Specification (Zero-Trust Firestore Rules)

## 1. Data Invariants
1. All writes require verified Firebase authentication (`request.auth != null && request.auth.token.email_verified == true`).
2. Users may only read and write their own `/users/{userId}`, `/users/{userId}/private/{docId}`, `/transactions/{txId}`, and `/vaults/{vaultId}`.
3. PII (`email`, `phone`) on `/users/{userId}` and `/users/{userId}/private/{docId}` is strictly isolated on read (`get` restricted to `isOwner(userId) || isAdmin()`, `list` restricted to `isBootstrappedAdmin()`), and users cannot mutate `balance`, `uid`, `email`, `provider`, or `createdAt` on update.
4. System settings (`/settings/{settingId}`) and cloud backups (`/backupSnapshots/{snapshotId}`) may only be created, updated, or deleted by an authorized Admin (`barracko009@gmail.com` with `email_verified == true` or verified entry in `/admins/{uid}`).
5. Every document enforces strict `keys().hasAll(...) && keys().hasOnly(...)` on create, `affectedKeys().hasOnly(...)` on update, immutable `uid`/`userId`/`createdAt`, server timestamp `request.time`, and string `.size()` limits.

## 2. Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. Unauthenticated read/write to `/users/u1`
2. Unverified email account (`email_verified: false`) attempting write to `/users/u1`
3. Shadow update injecting `{ role: 'admin' }` or `{ isVerified: true }` on `/users/u1`
4. Identity spoofing: user `u2` writing `/users/u1` or creating `/transactions/tx1` with `userId: 'u1'`
5. PII leak: user `u2` attempting `get` on `/users/u1/private/info`
6. Path ID poisoning: 200+ char or special-char document ID `/vaults/$$bad_id$$`
7. Value poisoning: writing a 500-char string into `title` or negative `balance`
8. Terminal state mutation: user trying to update a `vault` after `status == 'claimed'`
9. Privilege escalation: regular user writing `/admins/u1` or `/settings/system`
10. Blanket list scraping: user `u2` listing `/transactions` without `where('userId', '==', 'u2')`
11. Timestamp forgery: client passing `createdAt` different from `request.time`
12. Ghost update: changing `createdAt` or `userId` during update on `/vaults/{vaultId}`
