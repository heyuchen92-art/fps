const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;

// ==========================================
// 1. 原生 RFC 6455 WebSocket 协议实现（零依赖）
// ==========================================
const clients = new Set();

function encodeFrame(data) {
    const payload = Buffer.from(data, 'utf8');
    const len = payload.length;
    let header;

    if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x81; // FIN + Text frame
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
}

function parseFrames(buffer, onMessage, onClose) {
    let offset = 0;
    while (offset + 2 <= buffer.length) {
        const byte1 = buffer[offset];
        const byte2 = buffer[offset + 1];
        const opcode = byte1 & 0x0f;
        const isMasked = (byte2 & 0x80) !== 0;
        let payloadLen = byte2 & 0x7f;
        let headerLen = 2;

        if (payloadLen === 126) {
            if (offset + 4 > buffer.length) break;
            payloadLen = buffer.readUInt16BE(offset + 2);
            headerLen = 4;
        } else if (payloadLen === 127) {
            if (offset + 10 > buffer.length) break;
            payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
            headerLen = 10;
        }

        const maskLen = isMasked ? 4 : 0;
        const totalLen = headerLen + maskLen + payloadLen;
        if (offset + totalLen > buffer.length) break;

        if (opcode === 0x8) {
            onClose();
            return Buffer.alloc(0);
        }

        if (opcode === 0x1 || opcode === 0x2) {
            const payload = Buffer.alloc(payloadLen);
            if (isMasked) {
                const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
                const encoded = buffer.subarray(offset + headerLen + 4, offset + totalLen);
                for (let i = 0; i < payloadLen; i++) {
                    payload[i] = encoded[i] ^ mask[i % 4];
                }
            } else {
                buffer.copy(payload, 0, offset + headerLen, offset + totalLen);
            }
            onMessage(payload.toString('utf8'));
        }

        offset += totalLen;
    }
    return buffer.subarray(offset);
}

const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('WSS Shooter Server is running (Zero-Dependency Native WebSocket).');
});

server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
        socket.destroy();
        return;
    }

    const acceptKey = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');

    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );

    const ws = {
        socket,
        isOpen: true,
        send(obj) {
            if (this.isOpen && !socket.destroyed) {
                try {
                    socket.write(encodeFrame(typeof obj === 'string' ? obj : JSON.stringify(obj)));
                } catch (e) {
                    this.isOpen = false;
                }
            }
        }
    };

    clients.add(ws);
    handleConnection(ws);

    let recvBuffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
        recvBuffer = Buffer.concat([recvBuffer, chunk]);
        recvBuffer = parseFrames(
            recvBuffer,
            (msg) => ws.onmessage && ws.onmessage(msg),
            () => {
                if (ws.isOpen) {
                    ws.isOpen = false;
                    clients.delete(ws);
                    ws.onclose && ws.onclose();
                    socket.end();
                }
            }
        );
    });

    const cleanup = () => {
        if (ws.isOpen) {
            ws.isOpen = false;
            clients.delete(ws);
            ws.onclose && ws.onclose();
        }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
});

// ==========================================
// 2. 数据持久化（邮箱注册与好友数据）
// ==========================================
const DB_FILE = path.join(__dirname, 'users.json');
let usersDB = {};

function loadDB() {
    if (fs.existsSync(DB_FILE)) {
        try {
            usersDB = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        } catch (e) {
            usersDB = {};
        }
    }
}

function saveDB() {
    try {
        fs.writeFileSync(DB_FILE, JSON.stringify(usersDB, null, 2));
    } catch (e) {
        console.error('保存数据失败:', e);
    }
}

loadDB();

function hashPassword(password) {
    return crypto.createHash('sha256').update(String(password)).digest('hex');
}

// ==========================================
// 3. 游戏逻辑（大厅混战 + 好友系统 + 1v1决斗）
// ==========================================
const MAP_WIDTH = 1200;
const MAP_HEIGHT = 800;
const PLAYER_RADIUS = 20;
const BULLET_SPEED = 13;
const BULLET_RADIUS = 5;
const DUEL_WIN_SCORE = 5;

const onlineUsers = {}; // email -> ws
const players = {};     // email -> 玩家状态
let bullets = [];
const duelRooms = {};   // roomId -> { id, p1, p2 }

function getRandomColor() {
    const hue = Math.floor(Math.random() * 360);
    return `hsl(${hue}, 80%, 60%)`;
}

function broadcastToRoom(roomId, data) {
    const frame = encodeFrame(JSON.stringify(data));
    for (const email in players) {
        if (players[email].room === roomId) {
            const ws = onlineUsers[email];
            if (ws && ws.isOpen && !ws.socket.destroyed) {
                try {
                    ws.socket.write(frame);
                } catch (e) {}
            }
        }
    }
}

function sendFriendList(email) {
    const user = usersDB[email];
    const ws = onlineUsers[email];
    if (!user || !ws) return;

    const friendsInfo = user.friends.map(fEmail => {
        const fUser = usersDB[fEmail];
        const isOnline = Boolean(onlineUsers[fEmail]);
        const inDuel = isOnline && players[fEmail]?.room !== 'lobby';
        return {
            email: fEmail,
            username: fUser ? fUser.username : fEmail,
            online: isOnline,
            status: !isOnline ? '离线' : (inDuel ? '1v1决斗中' : '大厅空闲')
        };
    });

    const requestsInfo = user.friendRequests.map(reqEmail => {
        const reqUser = usersDB[reqEmail];
        return {
            email: reqEmail,
            username: reqUser ? reqUser.username : reqEmail
        };
    });

    ws.send({
        type: 'friends_update',
        friends: friendsInfo,
        requests: requestsInfo
    });
}

function notifyFriendsStatusChange(email) {
    const user = usersDB[email];
    if (!user) return;
    user.friends.forEach(fEmail => {
        if (onlineUsers[fEmail]) sendFriendList(fEmail);
    });
}

function spawnPlayerInLobby(email) {
    const user = usersDB[email];
    players[email] = {
        id: email,
        username: user.username,
        room: 'lobby',
        x: Math.random() * (MAP_WIDTH - 100) + 50,
        y: Math.random() * (MAP_HEIGHT - 100) + 50,
        angle: 0,
        hp: 100,
        score: 0,
        color: getRandomColor()
    };
    notifyFriendsStatusChange(email);
}

function startDuel(email1, email2) {
    const roomId = `duel_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    duelRooms[roomId] = { id: roomId, p1: email1, p2: email2 };

    if (players[email1]) {
        Object.assign(players[email1], { room: roomId, x: 150, y: MAP_HEIGHT / 2, hp: 100, score: 0 });
    }
    if (players[email2]) {
        Object.assign(players[email2], { room: roomId, x: MAP_WIDTH - 150, y: MAP_HEIGHT / 2, hp: 100, score: 0 });
    }

    bullets = bullets.filter(b => b.ownerId !== email1 && b.ownerId !== email2);

    const payload = {
        type: 'duel_start',
        roomId,
        winScore: DUEL_WIN_SCORE,
        p1: { email: email1, username: usersDB[email1].username },
        p2: { email: email2, username: usersDB[email2].username }
    };

    onlineUsers[email1]?.send(payload);
    onlineUsers[email2]?.send(payload);
    notifyFriendsStatusChange(email1);
    notifyFriendsStatusChange(email2);
}

function endDuel(roomId, winnerEmail, reason = 'normal') {
    const room = duelRooms[roomId];
    if (!room) return;

    const { p1, p2 } = room;
    const payload = {
        type: 'duel_end',
        winnerEmail,
        winnerName: winnerEmail && usersDB[winnerEmail] ? usersDB[winnerEmail].username : '无',
        reason
    };

    [p1, p2].forEach(email => {
        onlineUsers[email]?.send(payload);
        if (players[email]) {
            Object.assign(players[email], {
                room: 'lobby',
                hp: 100,
                score: 0,
                x: Math.random() * (MAP_WIDTH - 100) + 50,
                y: Math.random() * (MAP_HEIGHT - 100) + 50
            });
        }
        notifyFriendsStatusChange(email);
    });

    bullets = bullets.filter(b => b.room !== roomId);
    delete duelRooms[roomId];
}

function handleConnection(ws) {
    let currentUserEmail = null;

    ws.onmessage = (rawMsg) => {
        try {
            const data = JSON.parse(rawMsg);

            if (data.type === 'register') {
                const email = String(data.email || '').trim().toLowerCase();
                const username = String(data.username || '').trim().slice(0, 12);
                const password = String(data.password || '');

                if (!email || !email.includes('@') || !username || password.length < 4) {
                    return ws.send({ type: 'auth_error', message: '请填写有效邮箱、昵称及至少4位密码' });
                }
                if (usersDB[email]) {
                    return ws.send({ type: 'auth_error', message: '该邮箱已被注册' });
                }

                usersDB[email] = {
                    email,
                    username,
                    passwordHash: hashPassword(password),
                    friends: [],
                    friendRequests: []
                };
                saveDB();
                return ws.send({ type: 'register_success', message: '注册成功，请登录！' });
            }

            if (data.type === 'login') {
                const email = String(data.email || '').trim().toLowerCase();
                const password = String(data.password || '');
                const user = usersDB[email];

                if (!user || user.passwordHash !== hashPassword(password)) {
                    return ws.send({ type: 'auth_error', message: '邮箱或密码错误' });
                }
                if (onlineUsers[email]) {
                    return ws.send({ type: 'auth_error', message: '该账号已在其他设备登录' });
                }

                currentUserEmail = email;
                onlineUsers[email] = ws;
                spawnPlayerInLobby(email);
                console.log(`[登录] ${user.username} (${email})`);

                ws.send({
                    type: 'login_success',
                    user: { email, username: user.username },
                    mapWidth: MAP_WIDTH,
                    mapHeight: MAP_HEIGHT
                });
                sendFriendList(email);
                return;
            }

            if (!currentUserEmail || !players[currentUserEmail]) return;

            if (data.type === 'add_friend') {
                const targetQuery = String(data.target || '').trim().toLowerCase();
                let targetEmail = usersDB[targetQuery] ? targetQuery : null;

                if (!targetEmail) {
                    for (const e in usersDB) {
                        if (usersDB[e].username.toLowerCase() === targetQuery) {
                            targetEmail = e;
                            break;
                        }
                    }
                }

                if (!targetEmail) return ws.send({ type: 'toast', message: '未找到该用户' });
                if (targetEmail === currentUserEmail) return ws.send({ type: 'toast', message: '不能添加自己为好友' });

                const me = usersDB[currentUserEmail];
                const targetUser = usersDB[targetEmail];

                if (me.friends.includes(targetEmail)) return ws.send({ type: 'toast', message: '你们已经是好友了' });
                if (targetUser.friendRequests.includes(currentUserEmail)) {
                    return ws.send({ type: 'toast', message: '已发送过申请，等待对方确认' });
                }

                targetUser.friendRequests.push(currentUserEmail);
                saveDB();
                ws.send({ type: 'toast', message: `已向 ${targetUser.username} 发送好友申请` });
                sendFriendList(targetEmail);
                return;
            }

            if (data.type === 'respond_friend') {
                const fromEmail = data.fromEmail;
                const accept = Boolean(data.accept);
                const me = usersDB[currentUserEmail];
                const other = usersDB[fromEmail];

                me.friendRequests = me.friendRequests.filter(e => e !== fromEmail);

                if (accept && other) {
                    if (!me.friends.includes(fromEmail)) me.friends.push(fromEmail);
                    if (!other.friends.includes(currentUserEmail)) other.friends.push(currentUserEmail);
                    ws.send({ type: 'toast', message: `已添加 ${other.username} 为好友` });
                    onlineUsers[fromEmail]?.send({ type: 'toast', message: `${me.username} 同意了你的好友申请` });
                }
                saveDB();
                sendFriendList(currentUserEmail);
                if (other) sendFriendList(fromEmail);
                return;
            }

            if (data.type === 'duel_invite') {
                const targetEmail = data.targetEmail;
                const mePlayer = players[currentUserEmail];
                const targetPlayer = players[targetEmail];

                if (!onlineUsers[targetEmail] || !targetPlayer) {
                    return ws.send({ type: 'toast', message: '对方当前不在线' });
                }
                if (mePlayer.room !== 'lobby' || targetPlayer.room !== 'lobby') {
                    return ws.send({ type: 'toast', message: '你或对方正在决斗中' });
                }

                onlineUsers[targetEmail].send({
                    type: 'duel_request',
                    fromEmail: currentUserEmail,
                    fromUsername: usersDB[currentUserEmail].username
                });
                ws.send({ type: 'toast', message: '已发送 1v1 决斗邀请...' });
                return;
            }

            if (data.type === 'duel_response') {
                const fromEmail = data.fromEmail;
                const accept = Boolean(data.accept);

                if (!onlineUsers[fromEmail] || !players[fromEmail]) {
                    return ws.send({ type: 'toast', message: '邀请方已离线' });
                }
                if (!accept) {
                    return onlineUsers[fromEmail].send({
                        type: 'toast',
                        message: `${usersDB[currentUserEmail].username} 拒绝了你的 1v1 邀请`
                    });
                }
                if (players[currentUserEmail].room !== 'lobby' || players[fromEmail].room !== 'lobby') {
                    return ws.send({ type: 'toast', message: '有一方已进入其他决斗' });
                }

                startDuel(fromEmail, currentUserEmail);
                return;
            }

            if (data.type === 'leave_duel') {
                const room = players[currentUserEmail].room;
                if (room && room.startsWith('duel_') && duelRooms[room]) {
                    const duel = duelRooms[room];
                    const winner = duel.p1 === currentUserEmail ? duel.p2 : duel.p1;
                    endDuel(room, winner, '对方已认输离开决斗');
                }
                return;
            }

            if (data.type === 'update') {
                const p = players[currentUserEmail];
                p.x = Math.max(PLAYER_RADIUS, Math.min(MAP_WIDTH - PLAYER_RADIUS, Number(data.x) || 0));
                p.y = Math.max(PLAYER_RADIUS, Math.min(MAP_HEIGHT - PLAYER_RADIUS, Number(data.y) || 0));
                p.angle = Number(data.angle) || 0;
                return;
            }

            if (data.type === 'shoot') {
                const p = players[currentUserEmail];
                bullets.push({
                    room: p.room,
                    ownerId: currentUserEmail,
                    x: p.x + Math.cos(p.angle) * (PLAYER_RADIUS + 8),
                    y: p.y + Math.sin(p.angle) * (PLAYER_RADIUS + 8),
                    vx: Math.cos(p.angle) * BULLET_SPEED,
                    vy: Math.sin(p.angle) * BULLET_SPEED,
                    color: p.color
                });
                return;
            }
        } catch (err) {
            console.error('消息解析异常:', err);
        }
    };

    ws.onclose = () => {
        if (currentUserEmail) {
            console.log(`[下线] ${currentUserEmail}`);
            const p = players[currentUserEmail];
            if (p && p.room && p.room.startsWith('duel_') && duelRooms[p.room]) {
                const duel = duelRooms[p.room];
                const winner = duel.p1 === currentUserEmail ? duel.p2 : duel.p1;
                endDuel(p.room, winner, '对手断开连接');
            }
            delete onlineUsers[currentUserEmail];
            delete players[currentUserEmail];
            notifyFriendsStatusChange(currentUserEmail);
        }
    };
}

// 60FPS 主循环
setInterval(() => {
    for (let i = bullets.length - 1; i >= 0; i--) {
        const b = bullets[i];
        b.x += b.vx;
        b.y += b.vy;

        if (b.x < 0 || b.x > MAP_WIDTH || b.y < 0 || b.y > MAP_HEIGHT) {
            bullets.splice(i, 1);
            continue;
        }

        for (const email in players) {
            const p = players[email];
            if (p.room !== b.room || email === b.ownerId) continue;

            const dist = Math.hypot(b.x - p.x, b.y - p.y);
            if (dist < PLAYER_RADIUS + BULLET_RADIUS) {
                p.hp -= 20;
                bullets.splice(i, 1);

                if (p.hp <= 0) {
                    const killer = players[b.ownerId];
                    if (killer) {
                        killer.score += 1;
                        if (b.room.startsWith('duel_') && duelRooms[b.room]) {
                            if (killer.score >= DUEL_WIN_SCORE) {
                                endDuel(b.room, b.ownerId, '率先达到 5 杀获胜！');
                                break;
                            }
                        }
                    }

                    p.hp = 100;
                    if (b.room.startsWith('duel_') && duelRooms[b.room]) {
                        const duel = duelRooms[b.room];
                        p.x = email === duel.p1 ? 150 : MAP_WIDTH - 150;
                        p.y = MAP_HEIGHT / 2;
                    } else {
                        p.x = Math.random() * (MAP_WIDTH - 100) + 50;
                        p.y = Math.random() * (MAP_HEIGHT - 100) + 50;
                    }
                }
                break;
            }
        }
    }

    const activeRooms = new Set(['lobby', ...Object.keys(duelRooms)]);
    activeRooms.forEach(roomId => {
        const roomPlayers = {};
        for (const email in players) {
            if (players[email].room === roomId) {
                roomPlayers[email] = players[email];
            }
        }
        const roomBullets = bullets.filter(b => b.room === roomId);

        broadcastToRoom(roomId, {
            type: 'state',
            roomId,
            players: roomPlayers,
            bullets: roomBullets
        });
    });
}, 1000 / 60);

server.listen(PORT, () => {
    console.log(`零依赖射击游戏服务器已启动，监听端口: ${PORT}`);
});
