---
"@signe/room": patch
---

`@Request` routes match the whole request path, not only its start: `/status` no longer answers `/statusX` or `/status/extra`, `/users/:id` no longer answers `/users/1/extra`, and `POST /increment-more` no longer runs the `/increment` handler. A trailing slash is still accepted (`/status/`). The literal parts of a route path are matched as written (a `.` is no longer any character).
