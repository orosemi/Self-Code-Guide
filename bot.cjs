require('dotenv').config();
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require('discord.js');
const axios = require('axios');
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

// Environment Variables
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;
const OWNER_ID = process.env.OWNER_ID;
const WEB_PORT = process.env.WEB_PORT || 5000;
const BRIDGE_BASE_PORT = parseInt(process.env.BRIDGE_BASE_PORT || 3000);

// Database connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Initialize database tables
async function initDatabase() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        profile_picture TEXT,
        created_at BIGINT NOT NULL,
        needs_password_change BOOLEAN DEFAULT false
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at BIGINT NOT NULL
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        message TEXT NOT NULL,
        picture TEXT,
        created_at BIGINT NOT NULL
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS command_history (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        command TEXT NOT NULL,
        options JSONB,
        success BOOLEAN,
        result TEXT,
        created_at BIGINT NOT NULL
      )
    `);

    // Check if owner exists, if not create
    const ownerCheck = await client.query('SELECT * FROM users WHERE user_id = $1', [OWNER_ID]);
    if (ownerCheck.rows.length === 0) {
      await client.query(
        'INSERT INTO users (user_id, username, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5)',
        [OWNER_ID, 'Owner', hash(process.env.OWNER_PASSWORD || 'CHANGE_ME_NOW'), 'owner', Date.now()]
      );
      console.log('👑 Owner account created in database');
    }

    console.log('💾 Database initialized successfully');
  } finally {
    client.release();
  }
}

// Generate or load persistent encryption key
const KEY_FILE = path.join(__dirname, '.encryption.key');
let ENCRYPTION_KEY;
if (fs.existsSync(KEY_FILE)) {
  ENCRYPTION_KEY = fs.readFileSync(KEY_FILE);
} else {
  ENCRYPTION_KEY = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, ENCRYPTION_KEY);
  console.log('🔑 Generated new encryption key');
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

const webApp = express();
webApp.use(express.json({ limit: '2mb' }));
webApp.use(express.static('public'));

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir);
}

webApp.use('/uploads', express.static(uploadsDir));

// In-memory caches for live data (bridges, online sessions, typing)
let onlineSessions = new Map();
let typingUsers = new Set();
let userBridges = new Map();
let bridgePortCounter = BRIDGE_BASE_PORT;

function encrypt(text) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  return iv.toString('hex') + ':' + encrypted;
}

function decrypt(text) {
  const parts = text.split(':');
  const iv = Buffer.from(parts[0], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', ENCRYPTION_KEY, iv);
  let decrypted = decipher.update(parts[1], 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

function hash(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function createUserBridge(userId) {
  const port = bridgePortCounter++;
  userBridges.set(userId, {
    port: port,
    pendingCommand: null,
    commandResults: new Map(),
    commandIdCounter: 0,
    lastPoll: null,
    history: []
  });
  console.log(`✅ Created virtual bridge for user ${userId} on port ${port}`);
  return port;
}

function getUserBridge(userId) {
  if (!userBridges.has(userId)) {
    createUserBridge(userId);
  }
  return userBridges.get(userId);
}

// Database helper functions
async function getUser(userId) {
  const result = await pool.query('SELECT * FROM users WHERE user_id = $1', [userId]);
  return result.rows[0];
}

async function getUserByUsername(username) {
  const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
  return result.rows[0];
}

async function createUser(userId, username, passwordHash, role = 'user') {
  await pool.query(
    'INSERT INTO users (user_id, username, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (user_id) DO NOTHING',
    [userId, username, passwordHash, role, Date.now()]
  );
}

async function updateUser(userId, updates) {
  const setClauses = [];
  const values = [];
  let i = 1;

  if (updates.passwordHash !== undefined) {
    setClauses.push(`password_hash = $${i++}`);
    values.push(updates.passwordHash);
  }
  if (updates.profilePicture !== undefined) {
    setClauses.push(`profile_picture = $${i++}`);
    values.push(updates.profilePicture);
  }
  if (updates.needsPasswordChange !== undefined) {
    setClauses.push(`needs_password_change = $${i++}`);
    values.push(updates.needsPasswordChange);
  }

  values.push(userId);
  await pool.query(`UPDATE users SET ${setClauses.join(', ')} WHERE user_id = $${i}`, values);
}

async function deleteUser(userId) {
  await pool.query('DELETE FROM users WHERE user_id = $1', [userId]);
}

async function getAllUsers() {
  const result = await pool.query('SELECT * FROM users ORDER BY created_at');
  return result.rows;
}

async function getSession(token) {
  const result = await pool.query('SELECT * FROM sessions WHERE token = $1', [token]);
  return result.rows[0];
}

async function createSession(token, userId, username, role) {
  await pool.query(
    'INSERT INTO sessions (token, user_id, username, role, created_at) VALUES ($1, $2, $3, $4, $5)',
    [token, userId, username, role, Date.now()]
  );
}

async function deleteSession(token) {
  await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
}

async function deleteUserSessions(userId) {
  await pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
}

async function getChatMessages(limit = 100) {
  const result = await pool.query('SELECT * FROM chat_messages ORDER BY created_at DESC LIMIT $1', [limit]);
  return result.rows.reverse();
}

async function addChatMessage(id, viserId, username, message, picture) {
  await pool.query(
    'INSERT INTO chat_messages (id, user_id, username, message, picture, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, viserId, username, message, picture, Date.now()]
  );
  // Keep only last 100 messages
  await pool.query(`
    DELETE FROM chat_messages WHERE id NOT IN (
      SELECT id FROM chat_messages ORDER BY created_at DESC LIMIT 100
    )
  `);
}

async function saveCommandHistory(userId, command, options, success, result) {
  await pool.query(
    'INSERT INTO command_history (user_id, command, options, success, result, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [userId, command, JSON.stringify(options), success, result, Date.now()]
  );
}

const commands = [
  new SlashCommandBuilder()
    .setName('log')
    .setDescription('Send log to Studio output')
    .addStringOption(opt => opt.setName('message').setDescription('Log message').setRequired(true)),

  new SlashCommandBuilder()
    .setName('outputscript')
    .setDescription('Create ModuleScript in Studio')
    .addStringOption(opt => opt.setName('name').setDescription('Script name').setRequired(true))
    .addStringOption(opt => opt.setName('code').setDescription('Script code').setRequired(true)),

  new SlashCommandBuilder()
    .setName('viewscript')
    .setDescription('View script source code')
    .addStringOption(opt => opt.setName('path').setDescription('Script path').setRequired(true)),

  new SlashCommandBuilder()
    .setName('viewdatamodel')
    .setDescription('View game hierarchy'),

  new SlashCommandBuilder()
    .setName('execute')
    .setDescription('Execute Luau code')
    .addStringOption(opt => opt.setName('code').setDescription('Luau code').setRequired(true)),

  new SlashCommandBuilder()
    .setName('getchildren')
    .setDescription('Get children of instance')
    .addStringOption(opt => opt.setName('path').setDescription('Instance path').setRequired(true)),

  new SlashCommandBuilder()
    .setName('modifyscript')
    .setDescription('Modify a line in script')
    .addStringOption(opt => opt.setName('path').setDescription('Script path').setRequired(true))
    .addIntegerOption(opt => opt.setName('line').setDescription('Line number').setRequired(true))
    .addStringOption(opt => opt.setName('newcode').setDescription('New code').setRequired(true)),

  new SlashCommandBuilder()
    .setName('addline')
    .setDescription('Add a line to script')
    .addStringOption(opt => opt.setName('path').setDescription('Script path').setRequired(true))
    .addIntegerOption(opt => opt.setName('line').setDescription('Line number').setRequired(true))
    .addStringOption(opt => opt.setName('code').setDescription('Code to add').setRequired(true)),

  new SlashCommandBuilder()
    .setName('deleteline')
    .setDescription('Delete a line from script')
    .addStringOption(opt => opt.setName('path').setDescription('Script path').setRequired(true))
    .addIntegerOption(opt => opt.setName('line').setDescription('Line number').setRequired(true)),

  new SlashCommandBuilder()
    .setName('adduser')
    .setDescription('Add user to bot access')
    .addUserOption(opt => opt.setName('user').setDescription('User to add').setRequired(true))
    .addStringOption(opt => opt.setName('password').setDescription('Temporary password').setRequired(true)),

  new SlashCommandBuilder()
    .setName('removeuser')
    .setDescription('Remove user from bot')
    .addUserOption(opt => opt.setName('user').setDescription('User to remove').setRequired(true)),

  new SlashCommandBuilder()
    .setName('listusers')
    .setDescription('List all bot users')
].map(cmd => cmd.toJSON());

const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

(async () => {
  try {
    // Initialize database first
    await initDatabase();

    console.log('🔄 Registering slash commands...');
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('✅ Global commands registered! (May take up to 1 hour to appear)');
  } catch (error) {
    console.error('❌ Startup failed:', error);
  }
})();

client.on('ready', async () => {
  const users = await getAllUsers();
  console.log(`✅ Bot logged in as ${client.user.tag}`);
  console.log(`📊 Serving ${users.length} users`);
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;

  const userId = interaction.user.id;
  const cmdName = interaction.commandName;

  // Owner-only commands
  if (cmdName === 'adduser') {
    if (userId !== OWNER_ID) {
      return interaction.reply({ content: '❌ Only owner can add users!', ephemeral: true });
    }
    const targetUser = interaction.options.getUser('user');
    const tempPassword = interaction.options.getString('password');

    const existing = await getUser(targetUser.id);
    if (existing) {
      return interaction.reply({ content: `${targetUser.tag} already has access!`, ephemeral: true });
    }

    await createUser(targetUser.id, targetUser.username, hash(tempPassword), 'user');
    getUserBridge(targetUser.id);

    return interaction.reply({
      content: `✅ Added ${targetUser.tag}!\n\n**They should:**\n1. Go to the web dashboard\n2. Click "User Login"\n3. Username: ${targetUser.username}\n4. Password: ${tempPassword}\n\n⚠️ Tell them to change password after first login!`,
      ephemeral: true
    });
  }

  if (cmdName === 'removeuser') {
    if (userId !== OWNER_ID) {
      return interaction.reply({ content: '❌ Only owner can remove users!', ephemeral: true });
    }
    const targetUser = interaction.options.getUser('user');
    if (targetUser.id === OWNER_ID) {
      return interaction.reply({ content: '❌ Cannot remove owner!', ephemeral: true });
    }
    await deleteUser(targetUser.id);
    await deleteUserSessions(targetUser.id);
    userBridges.delete(targetUser.id);
    return interaction.reply({ content: `✅ Removed ${targetUser.tag}!`, ephemeral: true });
  }

  if (cmdName === 'listusers') {
    if (userId !== OWNER_ID) {
      return interaction.reply({ content: '❌ Only owner can view this!', ephemeral: true });
    }
    const users = await getAllUsers();
    let userList = '';
    for (const user of users) {
      const bridge = userBridges.get(user.user_id);
      const status = bridge && bridge.lastPoll && (Date.now() - bridge.lastPoll < 5000) ? '🟢' : '🔴';
      userList += `${status} ${user.username} (${user.role})\n`;
    }
    return interaction.reply({ content: `**Authorized Users:**\n${userList}`, ephemeral: true });
  }

  // Check authorization for Studio commands
  const user = await getUser(userId);
  if (!user) {
    return interaction.reply({
      content: '❌ You do not have permission! Ask the owner to add you with `/adduser`.',
      ephemeral: true
    });
  }

  await interaction.deferReply();

  try {
    const payload = {
      command: cmdName,
      options: {}
    };

    interaction.options.data.forEach(opt => {
      payload.options[opt.name] = opt.value;
    });

    const bridge = getUserBridge(userId);
    const commandId = ++bridge.commandIdCounter;

    bridge.pendingCommand = {
      id: commandId,
      command: payload.command,
      options: payload.options,
      timestamp: Date.now()
    };

    console.log(`[USER ${userId}] Command ${commandId}: ${cmdName}`);

    const timeout = setTimeout(() => {
      if (!bridge.commandResults.has(commandId)) {
        bridge.commandResults.set(commandId, {
          success: false,
          error: 'Studio connection timeout (10s)'
        });
      }
    }, 10000);

    const checkResult = setInterval(async () => {
      if (bridge.commandResults.has(commandId)) {
        clearInterval(checkResult);
        clearTimeout(timeout);

        const result = bridge.commandResults.get(commandId);
        bridge.commandResults.delete(commandId);

        // Save to command history
        await saveCommandHistory(userId, cmdName, payload.options, result.success, result.result || result.error);

        if (result.success) {
          interaction.editReply({
            embeds: [{
              title: '✅ Command Executed',
              description: `\`\`\`\n${result.result || 'Success'}\n\`\`\``,
              color: 0x00ff00
            }]
          });
        } else {
          interaction.editReply({
            embeds: [{
              title: '❌ Error',
              description: `\`\`\`\n${result.error}\n\`\`\``,
              color: 0xff0000
            }]
          });
        }
      }
    }, 100);

  } catch (error) {
    await interaction.editReply({
      embeds: [{
        title: '❌ Connection Error',
        description: `Failed to reach Studio: ${error.message}`,
        color: 0xff0000
      }]
    });
  }
});

// Built-in Bridge Endpoints
webApp.post('/bridge/:userId/poll', (req, res) => {
  const userId = req.params.userId;
  const bridge = getUserBridge(userId);

  bridge.lastPoll = Date.now();

  if (bridge.pendingCommand) {
    const cmd = bridge.pendingCommand;
    bridge.pendingCommand = null;
    console.log(`[BRIDGE ${userId}] Sending command ${cmd.id}`);
    res.json(cmd);
  } else {
    res.json({});
  }
});

webApp.post('/bridge/:userId/result', (req, res) => {
  const userId = req.params.userId;
  const { id, success, result, error } = req.body;
  const bridge = getUserBridge(userId);

  console.log(`[BRIDGE ${userId}] Result ${id}: ${success ? 'Success' : 'Failed'}`);

  bridge.commandResults.set(id, { success, result: result || error, error });
  res.json({ received: true });
});

webApp.get('/bridge/:userId/health', (req, res) => {
  const userId = req.params.userId;
  const bridge = getUserBridge(userId);
  const isConnected = bridge.lastPoll && (Date.now() - bridge.lastPoll < 5000);

  res.json({
    status: 'running',
    studioConnected: isConnected,
    lastPoll: bridge.lastPoll ? new Date(bridge.lastPoll).toISOString() : null,
    pendingCommands: bridge.pendingCommand ? 1 : 0,
    port: bridge.port
  });
});

webApp.get('/api/get-bridge', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    const session = await getSession(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const bridge = getUserBridge(session.user_id);
    const bridgeUrl = `${req.protocol}://${req.get('host')}/bridge/${session.user_id}`;

    res.json({
      success: true,
      url: bridgeUrl,
      pluginUrl: bridgeUrl
    });
  } catch (err) {
    res.json({ success: false, error: 'Failed to get bridge' });
  }
});

webApp.post('/api/login', async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.json({ success: false, error: 'Username and password required' });
  }

  const user = await getUserByUsername(username);
  if (!user || user.password_hash !== hash(password)) {
    return res.json({ success: false, error: 'Invalid username or password' });
  }

  getUserBridge(user.user_id);

  const sessionToken = crypto.randomBytes(32).toString('hex');
  const encryptedToken = encrypt(sessionToken);

  await createSession(sessionToken, user.user_id, user.username, user.role);

  onlineSessions.set(sessionToken, {
    userId: user.user_id,
    username: user.username,
    role: user.role,
    loginTime: Date.now()
  });

  res.json({ success: true, token: encryptedToken, user: user.username, role: user.role });
});

webApp.post('/api/change-password', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    const session = await getSession(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const { oldPassword, newPassword } = req.body;
    const user = await getUser(session.user_id);

    if (!user) {
      return res.json({ success: false, error: 'User not found' });
    }

    if (user.password_hash !== hash(oldPassword)) {
      return res.json({ success: false, error: 'Old password incorrect' });
    }

    if (!newPassword || newPassword.length < 6) {
      return res.json({ success: false, error: 'New password must be 6+ characters' });
    }

    await updateUser(session.user_id, { passwordHash: hash(newPassword), needsPasswordChange: false });

    res.json({ success: true, message: 'Password changed!' });
  } catch (err) {
    res.json({ success: false, error: 'Invalid session' });
  }
});

webApp.post('/api/upload-profile', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    const session = await getSession(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const { file } = req.body;
    if (!file) {
      return res.json({ success: false, error: 'No file provided' });
    }

    const buffer = Buffer.from(file, 'base64');
    if (buffer.length > 55 * 1024 * 1024) {
      return res.json({ success: false, error: 'File too large (max 55MB)' });
    }

    const user = await getUser(session.user_id);
    if (!user) {
      return res.json({ success: false, error: 'User not found' });
    }

    const fileName = `${user.user_id}_${Date.now()}`;
    const filePath = path.join(uploadsDir, fileName);

    fs.writeFileSync(filePath, buffer);

    if (user.profile_picture) {
      const oldPath = path.join(uploadsDir, user.profile_picture);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    }

    await updateUser(session.user_id, { profilePicture: fileName });

    res.json({ success: true, message: 'Profile picture updated!', picture: `/uploads/${fileName}` });
  } catch (err) {
    res.json({ success: false, error: 'Upload failed' });
  }
});

webApp.get('/api/online-users', async (req, res) => {
  const onlineList = [];
  for (const [token, session] of onlineSessions) {
    const user = await getUser(session.userId);
    onlineList.push({
      username: session.username,
      role: session.role,
      picture: user?.profile_picture ? `/uploads/${user.profile_picture}` : null,
      isTyping: typingUsers.has(session.userId)
    });
  }
  res.json({ success: true, users: onlineList });
});

webApp.post('/api/send-message', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    const session = await getSession(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const { message } = req.body;
    if (!message || message.trim().length === 0) {
      return res.json({ success: false, error: 'Empty message' });
    }

    const user = await getUser(session.user_id);
    const msgId = crypto.randomBytes(8).toString('hex');
    const picture = user?.profile_picture ? `/uploads/${user.profile_picture}` : null;

    await pool.query(
      'INSERT INTO chat_messages (id, user_id, username, message, picture, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [msgId, session.user_id, session.username, message.substring(0, 500), picture, Date.now()]
    );

    res.json({ success: true, message: { id: msgId, username: session.username, message: message.substring(0, 500), picture, timestamp: Date.now() } });
  } catch (err) {
    res.json({ success: false, error: 'Failed to send message' });
  }
});

webApp.get('/api/messages', async (req, res) => {
  const messages = await getChatMessages(100);
  res.json({
    success: true, messages: messages.map(m => ({
      id: m.id,
      username: m.username,
      userId: m.user_id,
      message: m.message,
      picture: m.picture,
      timestamp: parseInt(m.created_at)
    }))
  });
});

webApp.post('/api/typing', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    const session = await getSession(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const { isTyping } = req.body;

    if (isTyping) {
      typingUsers.add(session.user_id);
    } else {
      typingUsers.delete(session.user_id);
    }

    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: 'Failed to update typing status' });
  }
});

webApp.get('/api/user', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    const session = await getSession(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const user = await getUser(session.user_id);

    res.json({
      success: true,
      user: {
        userId: session.user_id,
        username: session.username,
        role: session.role,
        picture: user?.profile_picture ? `/uploads/${user.profile_picture}` : null
      }
    });
  } catch (err) {
    res.json({ success: false, error: 'Invalid session' });
  }
});

webApp.post('/api/logout', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    await deleteSession(decryptedToken);
    onlineSessions.delete(decryptedToken);
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: 'Logout failed' });
  }
});

webApp.get('/api/command-history', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];

  try {
    const decryptedToken = decrypt(token);
    const session = await getSession(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const result = await pool.query(
      'SELECT * FROM command_history WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [session.user_id]
    );

    res.json({ success: true, history: result.rows });
  } catch (err) {
    res.json({ success: false, error: 'Failed to get history' });
  }
});

webApp.get('/', (req, res) => {
  res.send(htmlDashboard);
});

const htmlDashboard = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Studio Bot Dashboard</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      min-height: 100vh;
      padding: 20px;
    }
    .login-container {
      background: white; border-radius: 12px; box-shadow: 0 20px 60px rgba(0,0,0,0.3);
      max-width: 400px; padding: 40px; margin: 100px auto; display: none;
    }
    .login-container.active { display: block; }
    .dashboard-container {
      background: white; border-radius: 12px; box-shadow: 0 20px 60px rgba(0,0,0,0.3);
      max-width: 1400px; padding: 30px; margin: 0 auto; display: none; grid-template-columns: 1fr 2fr 1fr; gap: 20px;
    }
    .dashboard-container.active { display: grid; }
    h1 { color: #333; margin-bottom: 20px; }
    h2 { color: #333; font-size: 18px; margin-bottom: 15px; }
    .login-tabs { display: flex; gap: 10px; margin-bottom: 30px; border-bottom: 2px solid #eee; }
    .login-tab {
      padding: 12px 20px; cursor: pointer; background: none; border: none; font-size: 14px;
      color: #999; border-bottom: 3px solid transparent; transition: all 0.3s;
    }
    .login-tab.active { color: #667eea; border-bottom-color: #667eea; }
    .login-form { display: none; }
    .login-form.active { display: block; }
    .form-group { margin-bottom: 20px; }
    .form-group label { display: block; margin-bottom: 8px; color: #555; font-weight: 500; }
    .form-group input {
      width: 100%; padding: 12px 16px; border: 2px solid #eee; border-radius: 8px;
      font-size: 14px; transition: border-color 0.3s;
    }
    .form-group input:focus { outline: none; border-color: #667eea; }
    .btn {
      width: 100%; padding: 14px; background: linear-gradient(135deg, #667eea, #764ba2);
      color: white; border: none; border-radius: 8px; font-size: 16px; cursor: pointer;
      transition: transform 0.2s, box-shadow 0.2s;
    }
    .btn:hover { transform: translateY(-2px); box-shadow: 0 5px 20px rgba(102, 126, 234, 0.4); }
    .error-msg { color: #e74c3c; font-size: 14px; margin-top: 10px; display: none; }
    .error-msg.show { display: block; }
    .success-msg { color: #27ae60; font-size: 14px; margin-top: 10px; display: none; }
    .success-msg.show { display: block; }
    .sidebar { background: #f8f9fa; border-radius: 8px; padding: 20px; }
    .main-content { padding: 0 20px; }
    .section { display: none; }
    .section.active { display: block; }
    .nav-btn {
      display: block; width: 100%; padding: 12px 16px; margin-bottom: 8px;
      background: white; border: 1px solid #eee; border-radius: 8px;
      text-align: left; cursor: pointer; transition: all 0.3s;
    }
    .nav-btn:hover { background: #667eea; color: white; }
    .nav-btn.active { background: #667eea; color: white; }
    .profile-section { text-align: center; margin-bottom: 30px; }
    .profile-pic {
      width: 80px; height: 80px; border-radius: 50%; object-fit: cover;
      border: 3px solid #667eea; margin-bottom: 10px;
    }
    .status-dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; margin-right: 8px; }
    .status-dot-large { width: 16px; height: 16px; border-radius: 50%; display: inline-block; margin-right: 12px; }
    .status-connected { background: #27ae60; }
    .status-disconnected { background: #e74c3c; }
    .bridge-status { display: flex; align-items: center; padding: 15px; background: #f8f9fa; border-radius: 8px; margin-bottom: 20px; }
    .plugin-code { background: #2d2d2d; color: #f8f8f2; padding: 15px; border-radius: 8px; font-family: monospace; font-size: 12px; max-height: 200px; overflow: auto; margin: 15px 0; white-space: pre-wrap; }
    .user-item { display: flex; align-items: center; padding: 12px; background: white; border-radius: 8px; margin-bottom: 8px; }
    .user-avatar { width: 40px; height: 40px; border-radius: 50%; object-fit: cover; margin-right: 12px; }
    .user-info { flex: 1; }
    .user-name { font-weight: 600; display: flex; align-items: center; }
    .user-role { font-size: 12px; color: #999; }
    .typing { font-size: 11px; color: #667eea; font-style: italic; }
    .messages-box { background: #f8f9fa; border-radius: 8px; padding: 15px; height: 300px; overflow-y: auto; margin-bottom: 15px; }
    .message { display: flex; margin-bottom: 12px; }
    .message-avatar { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; margin-right: 10px; }
    .message-content { flex: 1; }
    .message-header { font-weight: 600; font-size: 13px; margin-bottom: 4px; }
    .message-text { font-size: 14px; color: #333; }
    .message-input-container { display: flex; gap: 10px; }
    .message-input { flex: 1; padding: 12px; border: 2px solid #eee; border-radius: 8px; }
    .send-btn { padding: 12px 24px; background: #667eea; color: white; border: none; border-radius: 8px; cursor: pointer; }
    .logout-btn { background: #e74c3c; margin-top: 20px; }
    @media (max-width: 900px) {
      .dashboard-container.active { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>

<div class="login-container active" id="loginContainer">
  <h1>Studio Bot</h1>
  <div class="login-tabs">
    <button class="login-tab active" onclick="switchLoginTab('user')">User Login</button>
    <button class="login-tab" onclick="switchLoginTab('owner')">Owner Login</button>
  </div>
  
  <form class="login-form active" id="userLoginForm" onsubmit="userLogin(event)">
    <div class="form-group">
      <label>Username</label>
      <input type="text" id="userUsername" placeholder="Your username" required>
    </div>
    <div class="form-group">
      <label>Password</label>
      <input type="password" id="userPassword" placeholder="Your password" required>
    </div>
    <button type="submit" class="btn">Login</button>
    <div class="error-msg" id="userError"></div>
  </form>
  
  <form class="login-form" id="ownerLoginForm" onsubmit="ownerLogin(event)">
    <div class="form-group">
      <label>Owner Password</label>
      <input type="password" id="ownerPassword" placeholder="Owner password" required>
    </div>
    <button type="submit" class="btn">Login as Owner</button>
    <div class="error-msg" id="ownerError"></div>
  </form>
</div>

<div class="dashboard-container" id="dashboardContainer">
  <div class="sidebar">
    <div class="profile-section">
      <img class="profile-pic" id="profilePic" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ccircle cx='50' cy='50' r='50' fill='%23ddd'/%3E%3Ccircle cx='50' cy='35' r='15' fill='%23999'/%3E%3Cellipse cx='50' cy='70' rx='25' ry='20' fill='%23999'/%3E%3C/svg%3E" alt="Profile">
      <h3 id="profileName">User</h3>
    </div>
    
    <button class="nav-btn active" onclick="switchSection('profile')">Profile</button>
    <button class="nav-btn" onclick="switchSection('bridge')">Studio Bridge</button>
    <button class="nav-btn" onclick="switchSection('history')">Command History</button>
    <button class="nav-btn" id="adminBtn" style="display:none" onclick="switchSection('admin')">Admin Panel</button>
    <button class="nav-btn logout-btn" onclick="logout()">Logout</button>
  </div>
  
  <div class="main-content">
    <div class="section active" id="profileSection">
      <h2>Profile</h2>
      <div class="profile-section">
        <img class="profile-pic" id="profilePicLarge" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ccircle cx='50' cy='50' r='50' fill='%23ddd'/%3E%3Ccircle cx='50' cy='35' r='15' fill='%23999'/%3E%3Cellipse cx='50' cy='70' rx='25' ry='20' fill='%23999'/%3E%3C/svg%3E" alt="Profile" style="width:120px;height:120px;">
        <div style="margin-top:20px;">
          <input type="file" id="fileInput" accept="image/*" style="display:none" onchange="uploadProfile()">
          <button class="btn" style="width:auto;padding:10px 20px;" onclick="document.getElementById('fileInput').click()">Change Picture</button>
        </div>
        <div class="error-msg" id="uploadError"></div>
        <div class="success-msg" id="uploadSuccess"></div>
      </div>
      
      <h2 style="margin-top:30px;">Change Password</h2>
      <div class="form-group">
        <label>Current Password</label>
        <input type="password" id="oldPass" placeholder="Current password">
      </div>
      <div class="form-group">
        <label>New Password</label>
        <input type="password" id="newPass" placeholder="New password (6+ characters)">
      </div>
      <button class="btn" style="width:auto;padding:10px 20px;" onclick="changePassword()">Update Password</button>
      <div class="error-msg" id="passError"></div>
      <div class="success-msg" id="passSuccess"></div>
    </div>
    
    <div class="section" id="bridgeSection">
      <h2>Studio Bridge</h2>
      <div class="bridge-status">
        <span class="status-dot-large status-disconnected" id="bridgeStatusDot"></span>
        <span id="bridgeStatusText">Studio Not Connected</span>
      </div>
      <p>Copy this plugin code and paste it in a LocalScript inside a Roblox Studio plugin:</p>
      <div class="plugin-code" id="pluginCodeBox">Loading...</div>
      <button class="btn" style="width:auto;padding:10px 20px;margin-right:10px;" onclick="copyPluginCode()">Copy Plugin Code</button>
      <button class="btn" style="width:auto;padding:10px 20px;background:#27ae60;" onclick="testBridge()">Test Connection</button>
      <div class="error-msg" id="bridgeError"></div>
      <div class="success-msg" id="bridgeSuccess"></div>
    </div>
    
    <div class="section" id="historySection">
      <h2>Command History</h2>
      <div id="historyList" style="max-height:400px;overflow-y:auto;">Loading...</div>
    </div>
    
    <div class="section" id="adminSection">
      <h2>Admin Panel</h2>
      <p>Use Discord commands to manage users:</p>
      <ul style="margin:15px 0;padding-left:20px;">
        <li><code>/adduser @user password</code> - Add a user</li>
        <li><code>/removeuser @user</code> - Remove a user</li>
        <li><code>/listusers</code> - List all users</li>
      </ul>
    </div>
  </div>
  
  <div class="sidebar">
    <h2>Online Users</h2>
    <div id="onlineUsersList"></div>
    
    <h2 style="margin-top:30px;">Chat</h2>
    <div class="messages-box" id="messagesBox"></div>
    <div class="message-input-container">
      <input type="text" class="message-input" id="messageInput" placeholder="Type a message...">
      <button class="send-btn" onclick="sendMessage()">Send</button>
    </div>
  </div>
</div>

<script>
  let currentToken = null;
  let currentUser = null;
  let currentRole = null;
  let pluginCode = '';
  let pollInterval = null;
  let bridgeCheckInterval = null;

  function switchLoginTab(tab) {
    document.querySelectorAll('.login-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.login-form').forEach(f => f.classList.remove('active'));
    event.target.classList.add('active');
    document.getElementById(tab + 'LoginForm').classList.add('active');
  }

  async function userLogin(e) {
    e.preventDefault();
    const username = document.getElementById('userUsername').value;
    const password = document.getElementById('userPassword').value;
    const errorEl = document.getElementById('userError');
    errorEl.classList.remove('show');

    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const data = await res.json();

      if (data.success) {
        currentToken = data.token;
        currentUser = data.user;
        currentRole = data.role;
        loadSession();
      } else {
        errorEl.textContent = data.error;
        errorEl.classList.add('show');
      }
    } catch (err) {
      errorEl.textContent = 'Connection error';
      errorEl.classList.add('show');
    }
  }

  async function ownerLogin(e) {
    e.preventDefault();
    const password = document.getElementById('ownerPassword').value;
    const errorEl = document.getElementById('ownerError');
    errorEl.classList.remove('show');

    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Owner', password })
      });
      const data = await res.json();

      if (data.success) {
        currentToken = data.token;
        currentUser = data.user;
        currentRole = 'owner';
        loadSession();
      } else {
        errorEl.textContent = data.error;
        errorEl.classList.add('show');
      }
    } catch (err) {
      errorEl.textContent = 'Connection error';
      errorEl.classList.add('show');
    }
  }

  async function loadSession() {
    document.getElementById('loginContainer').classList.remove('active');
    document.getElementById('dashboardContainer').classList.add('active');
    document.getElementById('profileName').textContent = currentUser;

    if (currentRole === 'owner') {
      document.getElementById('adminBtn').style.display = 'block';
    }

    await loadUserProfile();
    await loadPluginCode();
    await loadCommandHistory();
    pollUpdates();
    pollInterval = setInterval(pollUpdates, 2000);
    bridgeCheckInterval = setInterval(checkBridgeStatus, 5000);
    checkBridgeStatus();
  }

  async function loadUserProfile() {
    try {
      const res = await fetch('/api/user', {
        headers: { 'Authorization': 'Bearer ' + currentToken }
      });
      const data = await res.json();
      if (data.success && data.user.picture) {
        document.getElementById('profilePic').src = data.user.picture;
        document.getElementById('profilePicLarge').src = data.user.picture;
      }
    } catch (err) {
      console.error(err);
    }
  }

  async function loadPluginCode() {
    try {
      const res = await fetch('/api/get-bridge', {
        headers: { 'Authorization': 'Bearer ' + currentToken }
      });
      const data = await res.json();
      
      if (data.success) {
        pluginCode = \`local HttpService = game:GetService("HttpService")

pcall(function() plugin:Activate(true) end)

local BRIDGE_URL = "\${data.pluginUrl}"
local POLL_INTERVAL = 2
local running = true

local function getInstanceFromPath(path)
    local parts = string.split(path, ".")
    local current = game
    for _, part in ipairs(parts) do
        if part ~= "game" then
            current = current:FindFirstChild(part)
            if not current then return nil end
        end
    end
    return current
end

local commands = {}

commands.log = function(options)
    print("[DISCORD BOT] " .. options.message)
    return true, "Logged: " .. options.message
end

commands.outputscript = function(options)
    local script = Instance.new("ModuleScript")
    script.Name = options.name
    script.Source = options.code
    script.Parent = game.ServerStorage
    return true, "Created ModuleScript: " .. options.name
end

commands.viewscript = function(options)
    local instance = getInstanceFromPath(options.path)
    if not instance or not instance:IsA("LuaSourceContainer") then
        return false, "Script not found"
    end
    return true, instance.Source
end

commands.execute = function(options)
    local func, err = loadstring(options.code)
    if not func then return false, "Syntax error: " .. tostring(err) end
    local success, result = pcall(func)
    if success then return true, tostring(result or "Success")
    else return false, "Error: " .. tostring(result) end
end

commands.getchildren = function(options)
    local instance = getInstanceFromPath(options.path)
    if not instance then return false, "Instance not found" end
    local children = ""
    for _, child in ipairs(instance:GetChildren()) do
        children = children .. child.Name .. " (" .. child.ClassName .. ")"
    end
    return true, children
end

task.spawn(function()
    print("[DISCORD BOT] 🚀 Plugin started!")
    print("[DISCORD BOT] 🌉 Bridge URL: " .. BRIDGE_URL)
    print("[DISCORD BOT] ⏰ Poll interval: " .. POLL_INTERVAL .. "s")
    
    local connectionAttempts = 0
    
    while running do
        local success, response = pcall(function()
            return HttpService:PostAsync(
                BRIDGE_URL .. "/poll",
                "{}",
                Enum.HttpContentType.ApplicationJson
            )
        end)

        if success then
            connectionAttempts = 0
            
            local parseSuccess, data = pcall(function()
                return HttpService:JSONDecode(response)
            end)
            
            if parseSuccess and data.command then
                print("[DISCORD BOT] 📥 Command received: " .. data.command)
                
                local cmdSuccess, result
                local handler = commands[data.command]
                
                if handler then
                    cmdSuccess, result = handler(data.options)
                else
                    cmdSuccess = false
                    result = "Unknown command: " .. data.command
                end
                
                pcall(function()
                    HttpService:PostAsync(
                        BRIDGE_URL .. "/result",
                        HttpService:JSONEncode({
                            id = data.id,
                            success = cmdSuccess,
                            result = result
                        }),
                        Enum.HttpContentType.ApplicationJson,
                        false
                    )
                end)
                
                print("[DISCORD BOT] ✅ Result sent for command " .. data.id)
            end
        else
            connectionAttempts = connectionAttempts + 1
            warn("[DISCORD BOT] ❌ Connection error (attempt " .. connectionAttempts .. "): " .. tostring(response))
            
            if connectionAttempts == 1 then
                warn("[DISCORD BOT] 💡 Make sure HTTP is enabled in Game Settings!")
                warn("[DISCORD BOT] 💡 Home → Game Settings → Security → ✅ Allow HTTP Requests")
            end
        end

        task.wait(POLL_INTERVAL)
    end
end)

plugin.Unloading:Connect(function() running = false end)
print("[DISCORD BOT] Ready!")\`;
        
        document.getElementById('pluginCodeBox').textContent = pluginCode;
      }
    } catch (err) {
      console.error(err);
    }
  }

  async function loadCommandHistory() {
    try {
      const res = await fetch('/api/command-history', {
        headers: { 'Authorization': 'Bearer ' + currentToken }
      });
      const data = await res.json();
      if (data.success) {
        const historyEl = document.getElementById('historyList');
        if (data.history.length === 0) {
          historyEl.innerHTML = '<p style="color:#999;text-align:center;">No command history yet</p>';
        } else {
          historyEl.innerHTML = data.history.map(h => \`
            <div style="padding:10px;background:#f8f9fa;border-radius:8px;margin-bottom:8px;">
              <div style="display:flex;justify-content:space-between;">
                <strong>\${h.command}</strong>
                <span style="color:\${h.success ? '#27ae60' : '#e74c3c'}">\${h.success ? 'Success' : 'Failed'}</span>
              </div>
              <div style="font-size:12px;color:#999;margin-top:5px;">\${new Date(parseInt(h.created_at)).toLocaleString()}</div>
              <div style="font-size:13px;margin-top:5px;font-family:monospace;background:#2d2d2d;color:#f8f8f2;padding:8px;border-radius:4px;max-height:100px;overflow:auto;">\${h.result || 'No output'}</div>
            </div>
          \`).join('');
        }
      }
    } catch (err) {
      console.error(err);
    }
  }

  function copyPluginCode() {
    navigator.clipboard.writeText(pluginCode).then(() => {
      const successEl = document.getElementById('bridgeSuccess');
      successEl.textContent = 'Plugin code copied!';
      successEl.classList.add('show');
      setTimeout(() => successEl.classList.remove('show'), 3000);
    });
  }

 async function testBridge() {
  const errorEl = document.getElementById('bridgeError');
  const successEl = document.getElementById('bridgeSuccess');
  successEl.classList.remove('show');
  errorEl.classList.remove('show');

  try {
    const res = await fetch('/api/get-bridge', {
      headers: { 'Authorization': 'Bearer ' + currentToken }
    });
    const data = await res.json();
    
    if (data.success) {
      const healthRes = await fetch(data.url + '/health');
      if (healthRes.ok) {
        const health = await healthRes.json();
        if (health.studioConnected) {
          successEl.textContent = '✅ Studio is connected and ready!';
          successEl.classList.add('show');
          updateBridgeStatus(true);
        } else {
          errorEl.textContent = '⚠️ Bridge is online but Studio plugin not polling yet. Make sure plugin is running in Studio.';
          errorEl.classList.add('show');
          updateBridgeStatus(false);
        }
      } else {
        errorEl.textContent = '❌ Bridge endpoint not responding';
        errorEl.classList.add('show');
        updateBridgeStatus(false);
      }
    } else {
      errorEl.textContent = '❌ Failed to get bridge URL: ' + (data.error || 'Unknown error');
      errorEl.classList.add('show');
      updateBridgeStatus(false);
    }
  } catch (err) {
    errorEl.textContent = '❌ Connection error: ' + err.message + '. Make sure the plugin is installed and HTTP is enabled in Studio.';
    errorEl.classList.add('show');
    updateBridgeStatus(false);
  }
}

  async function checkBridgeStatus() {
    try {
      const res = await fetch('/api/get-bridge', {
        headers: { 'Authorization': 'Bearer ' + currentToken }
      });
      const data = await res.json();
      if (data.success) {
        const healthRes = await fetch(data.url + '/health');
        if (healthRes.ok) {
          const health = await healthRes.json();
          updateBridgeStatus(health.studioConnected);
        } else {
          updateBridgeStatus(false);
        }
      }
    } catch (err) {
      updateBridgeStatus(false);
    }
  }

  function updateBridgeStatus(connected) {
    const dot = document.getElementById('bridgeStatusDot');
    const text = document.getElementById('bridgeStatusText');
    if (connected) {
      dot.className = 'status-dot-large status-connected';
      text.textContent = 'Studio Connected';
    } else {
      dot.className = 'status-dot-large status-disconnected';
      text.textContent = 'Studio Not Connected';
    }
  }

  async function uploadProfile() {
    const file = document.getElementById('fileInput').files[0];
    if (!file) return;
    const errorEl = document.getElementById('uploadError');
    const successEl = document.getElementById('uploadSuccess');
    errorEl.classList.remove('show');
    successEl.classList.remove('show');

    if (file.size > 5 * 1024 * 1024) {
      errorEl.textContent = 'File too large (max 5MB)';
      errorEl.classList.add('show');
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
      const base64 = e.target.result.split(',')[1];
      try {
        const res = await fetch('/api/upload-profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + currentToken },
          body: JSON.stringify({ file: base64 })
        });
        const data = await res.json();
        if (data.success) {
          document.getElementById('profilePic').src = data.picture + '?t=' + Date.now();
          document.getElementById('profilePicLarge').src = data.picture + '?t=' + Date.now();
          successEl.textContent = data.message;
          successEl.classList.add('show');
        } else {
          errorEl.textContent = data.error;
          errorEl.classList.add('show');
        }
      } catch (err) {
        errorEl.textContent = 'Upload failed';
        errorEl.classList.add('show');
      }
    };
    reader.readAsDataURL(file);
  }

  function switchSection(section) {
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    event.target.classList.add('active');
    document.getElementById(section + 'Section').classList.add('active');
    if (section === 'history') loadCommandHistory();
  }

  async function changePassword() {
    const oldPass = document.getElementById('oldPass').value;
    const newPass = document.getElementById('newPass').value;
    const successEl = document.getElementById('passSuccess');
    const errorEl = document.getElementById('passError');
    successEl.classList.remove('show');
    errorEl.classList.remove('show');

    if (!oldPass || !newPass) {
      errorEl.textContent = 'Fill in all fields';
      errorEl.classList.add('show');
      return;
    }

    try {
      const res = await fetch('/api/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + currentToken },
        body: JSON.stringify({ oldPassword: oldPass, newPassword: newPass })
      });
      const data = await res.json();
      if (data.success) {
        successEl.textContent = data.message;
        successEl.classList.add('show');
        document.getElementById('oldPass').value = '';
        document.getElementById('newPass').value = '';
      } else {
        errorEl.textContent = data.error;
        errorEl.classList.add('show');
      }
    } catch (err) {
      errorEl.textContent = 'Connection error';
      errorEl.classList.add('show');
    }
  }

  async function sendMessage() {
    const input = document.getElementById('messageInput');
    const message = input.value.trim();
    if (!message) return;

    try {
      await fetch('/api/send-message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + currentToken },
        body: JSON.stringify({ message })
      });
      input.value = '';
    } catch (err) {
      console.error(err);
    }
  }

  async function pollUpdates() {
    try {
      const onlineRes = await fetch('/api/online-users');
      const onlineData = await onlineRes.json();
      if (onlineData.success) updateOnlineUsers(onlineData.users);

      const messagesRes = await fetch('/api/messages');
      const messagesData = await messagesRes.json();
      if (messagesData.success) updateMessages(messagesData.messages);
    } catch (err) {
      console.error(err);
    }
  }

  function updateOnlineUsers(users) {
    const list = document.getElementById('onlineUsersList');
    if (users.length === 0) {
      list.innerHTML = '<div style="text-align:center;color:#999;padding:20px;">No users online</div>';
      return;
    }
    list.innerHTML = users.map(user => \`
      <div class="user-item">
        <img class="user-avatar" src="\${user.picture || "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ccircle cx='50' cy='50' r='50' fill='%23ddd'/%3E%3Ccircle cx='50' cy='35' r='15' fill='%23999'/%3E%3Cellipse cx='50' cy='70' rx='25' ry='20' fill='%23999'/%3E%3C/svg%3E"}" alt="\${user.username}">
        <div class="user-info">
          <div class="user-name"><span class="status-dot status-connected"></span>\${user.username}</div>
          <div class="user-role">\${user.role}</div>
          \${user.isTyping ? '<div class="typing">typing...</div>' : ''}
        </div>
      </div>
    \`).join('');
  }

  function updateMessages(messages) {
    const box = document.getElementById('messagesBox');
    if (messages.length === 0) {
      box.innerHTML = '<div style="text-align:center;color:#999;padding:20px;">No messages yet</div>';
      return;
    }
    box.innerHTML = messages.map(msg => \`
      <div class="message">
        <img class="message-avatar" src="\${msg.picture || "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ccircle cx='50' cy='50' r='50' fill='%23ddd'/%3E%3Ccircle cx='50' cy='35' r='15' fill='%23999'/%3E%3Cellipse cx='50' cy='70' rx='25' ry='20' fill='%23999'/%3E%3C/svg%3E"}" alt="\${msg.username}">
        <div class="message-content">
          <div class="message-header">\${msg.username}</div>
          <div class="message-text">\${msg.message}</div>
        </div>
      </div>
    \`).join('');
    box.scrollTop = box.scrollHeight;
  }

  document.getElementById('messageInput').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendMessage(); }
  });

  function logout() {
    clearInterval(pollInterval);
    clearInterval(bridgeCheckInterval);
    fetch('/api/logout', { method: 'POST', headers: { 'Authorization': 'Bearer ' + currentToken } });
    currentToken = null;
    currentUser = null;
    document.getElementById('dashboardContainer').classList.remove('active');
    document.getElementById('loginContainer').classList.add('active');
  }
</script>

</body>
</html>`;

webApp.listen(WEB_PORT, '0.0.0.0', () => {
  console.log(`🌐 Web dashboard: http://0.0.0.0:${WEB_PORT}`);
  console.log(`🔒 Sessions encrypted with AES-256`);
  console.log(`🌉 Built-in bridge system active`);
  console.log(`💾 Data persisted to PostgreSQL`);
});

client.login(DISCORD_TOKEN);
