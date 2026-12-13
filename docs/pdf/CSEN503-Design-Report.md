# CSEN 503 Project Design Report

## Real-Time Client-Server Messaging System

This report presents the system design, implementation choices, and a scoped performance evaluation.

## 1. Project overview

- **Goal:** Let multiple phone or laptop browsers exchange messages through one laptop acting as the server on a shared Wi-Fi network.
- **Architecture:** A mobile-friendly web client talks to a Node.js server. Express serves the UI and REST API; Socket.IO provides the second real-time protocol; SQLite stores accounts, groups, messages, sessions, and delivery status.
- **Runtime:** The server binds to all network interfaces and prints a Wi-Fi URL. Clients on the same local network can open that address in a browser.
- **Code organization:** `public/` contains the UI and browser clients, `server/` contains routes and services, `shared/` contains message validation/encoding, and `test/` contains focused automated coverage.

## 2. Design decisions by IP-stack layer

- **Network / link:** The laptop is the server endpoint and the phones are client endpoints. The team uses the local Wi-Fi LAN; the server prints its IPv4 address for client setup instead of implementing service discovery. This fits the assignment's same-network deployment model.
- **Transport:** Both application protocols use TCP. REST uses HTTP requests and long polling; Socket.IO keeps a live connection for server push and uses heartbeat timeouts to detect closed clients. The implementation compares application-layer exchanges, not TCP against UDP.
- **Application:** Both protocols share the same message fields, UUID message IDs, destination rules, authentication session, and SQLite message store. Shared validation reduces differences in accepted message formats.
- **Storage:** SQLite uses foreign keys and write-ahead logging. Monotonic message sequence cursors order history and reconnect catch-up even when timestamps match.

## 3. Application architecture

- Express mounts authentication, user, group, message, and metrics routes. Socket.IO authenticates the same session cookie and routes each connection to a per-user room.
- The message store writes a message before notifying recipients. REST and WebSocket sends therefore use the same persistent record and duplicate check.
- Online state combines active WebSocket connections, REST long polls, and recent authenticated requests. A disconnected socket is handled independently from other clients.
- The dashboard samples connection counts, message and byte rates, send latency, and delivery latency for REST and WebSocket.
## 4. Application protocols

- **Shared message format:** `{ id, recipientId, groupId, body }`. The client creates a UUID `id` and reuses it unchanged on retries. Exactly one destination field is supplied: `recipientId` for a private chat or `groupId` for a group. `body` is the message text (1-4,000 characters); punctuation, line breaks, tabs, and leading/trailing whitespace are preserved.
- **REST / long polling:** Authenticated JSON endpoints send messages with `POST /api/messages`, read cursor-based history, wait for incoming messages with a poll request, and acknowledge delivery. The server replies to each HTTP request; the browser repeats polls using the returned cursor. A 25-second poll timeout bounds each wait.
- **Socket.IO:** The browser sends the same message fields in `message:send`. The server acknowledges the send and pushes `message:new` to the recipient's user room. `presence:list` and `presence` carry current online state. Heartbeats use a 5-second ping interval and a 5-second timeout.
- **Difference:** Both protocols use TCP, the same login session, message rules, and persistent records. REST uses separate HTTP requests and long polling for incoming messages; Socket.IO keeps a connection open for server push and uses an event acknowledgement for the sender.
- **Cross-protocol recovery:** A reconnecting client reloads history after its cursor. Messages saved through REST are also detected by the socket path, so protocol changes do not require separate message stores.
- **Reliability:** Clients generate UUIDs and reuse them on retries; the server treats an exact retry as the same message. Persistent history and cursor pagination support offline catch-up. Delivery moves through pending, sent, and delivered states.

## 5. User interface and additional functionality

- The browser UI provides registration/login, separate private and group conversations, unread counts, last-message summaries, sender names in groups, online indicators, delivery states, and a REST/WebSocket selector.
- **Two features selected for evaluation:** (1) registration and persistent storage, using salted `scrypt` password hashes and SQLite for sessions and messages; (2) group chat, with member management, creator-controlled invitations, group delivery, and offline history. The metrics dashboard supports the evaluation and is not one of the two selected features.
- **Limits:** stored messages are not end-to-end encrypted. Group delivery is one stored group message with per-recipient delivery status; the sender is not included as a recipient of their own message.
- The session token is random, stored hashed in SQLite, and delivered in an `HttpOnly` cookie. The production cookie is marked `Secure` when HTTPS deployment is configured.
- End-to-end encryption is not implemented. It is an optional example in the assignment, not a required feature for this design.

## 6. Performance evaluation

- **Setup:** One Windows laptop ran the server and clients on `127.0.0.1`, using a temporary disk-backed SQLite database. REST private and Socket.IO private each used one sender and one recipient; Socket.IO group used one sender and two recipients. Each scenario had 5 unmeasured warm-up messages followed by 40 measured sequential messages.
- **Payload size:** Every measured message used the same body: 100 ASCII `x` characters (100 UTF-8 bytes).
- **Latency:** Measured from immediately before send until each recipient's message event. Private scenarios have 40 samples each; the group scenario records both recipient events (80 samples).
- **Throughput:** Completed group or private messages per second over the sequential run. The next send waited until all intended recipients received the message and their apps acknowledged delivery. Throughput is 40 divided by total measured-loop seconds.
- **Percentiles:** Samples were sorted and the value at `floor(p * n)` was reported, matching the project's metrics summary method.

| Metric | REST private | Socket.IO private | Socket.IO group (2 recipients) |
| --- | ---: | ---: | ---: |
| Median end-to-end latency (ms) | 506.78 | 0.35 | 0.34 |
| 95th percentile latency (ms) | 515.91 | 0.66 | 0.51 |
| Sequential end-to-end throughput (messages/s) | 1.97 | 1,103.62 | 807.17 |

- REST private delivery was dominated by its 500 ms long-poll check interval in this local setup. Socket.IO delivered events in under 1 ms in this run; localhost timing is not a general network-performance claim.
- Group Socket.IO median event latency was 0.34 ms compared with 0.35 ms for private Socket.IO, a difference too small to treat as a meaningful group-chat advantage in one local run. Group throughput was lower (807.17 versus 1,103.62 messages/s), consistent with sending to two recipients and waiting for two acknowledgements.
- These numbers are a measured localhost baseline, not a phone-over-Wi-Fi result. The dashboard can be used to repeat measurements with phones on the target Wi-Fi and different client counts.

## 7. Findings

- **Protocol comparison:** Socket.IO had lower measured median and 95th-percentile latency than REST in this workload. The REST result reflects its 500 ms long-poll interval; both protocols use TCP, so this compares application-layer behavior.
- **Group-chat comparison:** The two-recipient Socket.IO run had similar median event latency to private Socket.IO (0.34 vs 0.35 ms) and lower throughput (807.17 vs 1,103.62 messages/s), with twice the recipient notifications and acknowledgements.
- **Scope:** These results describe one localhost run with sequential sends and one fixed message size. They do not measure Wi-Fi conditions, concurrent senders, larger groups, or behavior at higher connection counts; results may differ on phones and a shared access point.
- **Repeatability:** The metrics dashboard reports connection counts, message and byte rates, send latency, and delivery latency for both protocols. Repeating the same 100-byte body, client counts, and scenarios on deployment Wi-Fi provides a direct comparison under actual device and network conditions.
