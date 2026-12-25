# Axom Prep Firestore Security Specification

## Core Invariants
1. **Verified Gmail Ownership**: Students must authenticate with Firebase Auth and have `request.auth.token.email_verified == true`.
2. **Owner-Only Privilege Isolation**: Only `modanmorang97@gmail.com` (`email_verified == true`) or verified `/admins/{uid}` documents hold `isAdmin()`. Students cannot elevate roles or modify their own subscription, payment status, block state, or authorized device.
3. **Paid Question Protection**: Free Demo Set 1 questions (`testSetNumber == 1` or absent) and All Assam Free Tests / Daily Tests remain readable according to existing rules. Paid Set >= 2 questions in `/questions` are readable only by Admin or active non-blocked subscribers; writes to `/questions`, `/settings`, `/backups`, `/daily_tests`, `/ai_mock_*`, `/all_assam_free_tests`, `/subscription_config`, `/activity_logs` are strictly Admin-only.
4. **Pending-Until-Verified Payments**: Students can create `/payment_requests` and `/orders` only for their own `uid` with `status == 'pending'` and `activationApplied == false`. Only `isAdmin()` can approve/reject payments.
5. **Explicit Device Change Approval**: Students can create `/device_change_requests` only for their own `uid` with `status == 'pending'`. Only `isAdmin()` can approve/reject device transfers, reset devices, or block accounts.
