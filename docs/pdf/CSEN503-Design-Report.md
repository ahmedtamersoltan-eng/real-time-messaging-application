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

- **REST / long polling:** Authenticated JSON endpoints register and log in users, list users and groups, send messages, read cursor-based history, poll for incoming messages, and acknowledge delivery. Poll requests wait for messages or a timeout, then the client reconnects with the returned cursor.
- **Socket.IO:** The browser sends `message:send`; the server confirms through an acknowledgement and pushes `message:new` to the receiver's user room. `presence:list` and `presence` carry current online state. Heartbeats use a 10-second ping interval and a 5-second timeout.
- **Cross-protocol recovery:** A reconnecting client reloads history after its cursor. Messages saved through REST are also detected by the socket path, so protocol changes do not require separate message stores.
- **Reliability:** Clients generate UUIDs and reuse them on retries; the server treats an exact retry as the same message. Persistent history and cursor pagination support offline catch-up. Delivery moves through pending, sent, and delivered states.

## 5. User interface and additional functionality

- The browser UI provides registration/login, separate private and group conversations, unread counts, last-message summaries, sender names in groups, online indicators, delivery states, and a REST/WebSocket selector.
- **Selected additional features:** account registration with salted `scrypt` password hashes; session and message persistence in SQLite; group creation, membership, creator-controlled invitations, and leaving; plus a live metrics dashboard. The assignment requires two additional features, and the repository implements several.
- The session token is random, stored hashed in SQLite, and delivered in an `HttpOnly` cookie. The production cookie is marked `Secure` when HTTPS deployment is configured.
- End-to-end encryption is not implemented. It is an optional example in the assignment, not a required feature for this design.

## 6. Performance evaluation

- **Workload:** 40 sequential messages per scenario, using the SQLite-backed application on one machine with server and clients on localhost.
- **Latency:** Measured from immediately before send until the recipient's message event. The group scenario records both recipient events (80 delivery samples).
- **Throughput:** Sender messages per second in a sequential send-and-ack loop. Private messaging uses one sender and one recipient; group messaging uses one sender and two recipients.

| Metric | REST private | Socket.IO private | Socket.IO group (2 recipients) |
| --- | ---: | ---: | ---: |
| Median end-to-end latency (ms) | 513.25 | 0.37 | 0.45 |
| 95th percentile latency (ms) | 516.15 | 1.26 | 2.22 |
| Sequential sender throughput (messages/s) | 1.95 | 900.76 | 535.25 |

- REST private delivery was dominated by its 500 ms long-poll check interval in this local setup; the result is not a general network-performance claim.
- For the additional group-chat feature, the two-recipient Socket.IO run had a 0.45 ms median recipient-event latency versus 0.37 ms for private Socket.IO. Sequential throughput was 535.25 group messages/s versus 900.76 private messages/s, with twice the recipient fan-out and acknowledgement work.
- These numbers are a reproducible baseline, not a phone-over-Wi-Fi result. The dashboard can be used to repeat measurements with phones on the target Wi-Fi and different client counts.

## 7. Findings

- **Protocol comparison:** Socket.IO had lower measured median and 95th-percentile latency than REST in this workload. The REST result reflects its 500 ms long-poll check interval; both protocols use TCP, so this compares application-layer behavior.
- **Group-chat comparison:** Sending to two group members increased Socket.IO median recipient-event latency from 0.37 ms to 0.45 ms and reduced sequential sender throughput from 900.76 to 535.25 messages/s. Group delivery involves two recipient notifications and acknowledgements.
- **Scope:** These results describe one localhost run with sequential sends. They do not measure Wi-Fi conditions, concurrent senders, larger groups, or behavior at higher connection counts; results may differ on phones and a shared access point.
- **Repeatability:** The metrics dashboard reports connection counts, message and byte rates, send latency, and delivery latency for both protocols. Repeating equal-sized private and group message runs on the deployment Wi-Fi provides a direct comparison under actual device and network conditions.
