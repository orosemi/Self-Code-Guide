require('dotenv').config();
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require('discord.js');
const axios = require('axios');
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Environment Variables (CREATE A .env FILE!)
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID; // Optional - remove for global commands
const OWNER_ID = process.env.OWNER_ID;
const WEB_PORT = process.env.WEB_PORT || 5000;
const BRIDGE_BASE_PORT = parseInt(process.env.BRIDGE_BASE_PORT || 3000);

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

let users = new Map();
let sessions = new Map();
let onlineSessions = new Map();
let chatMessages = [];
let typingUsers = new Set();

// Built-in Bridge System
let userBridges = new Map(); // userId -> { port, pendingCommand, commandResults, commandIdCounter, lastPoll }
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

// Initialize owner account
users.set(OWNER_ID, {
  userId: OWNER_ID,
  username: 'Owner',
  passwordHash: hash(process.env.OWNER_PASSWORD || 'CHANGE_ME_NOW'),
  role: 'owner',
  profilePicture: null,
  createdAt: Date.now()
});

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
    console.log('🔄 Registering slash commands...');
    
 
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
      console.log('✅ Global commands registered! (May take up to 1 hour to appear)');
    
  } catch (error) {
    console.error('❌ Command registration failed:', error);
  }
})();

client.on('ready', () => {
  console.log(`✅ Bot logged in as ${client.user.tag}`);
  console.log(`📊 Serving ${users.size} users`);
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
    
    if (users.has(targetUser.id)) {
      return interaction.reply({ content: `${targetUser.tag} already has access!`, ephemeral: true });
    }
    
    users.set(targetUser.id, {
      userId: targetUser.id,
      username: targetUser.username,
      passwordHash: hash(tempPassword),
      role: 'user',
      profilePicture: null,
      createdAt: Date.now()
    });
    
    getUserBridge(targetUser.id);
    
    return interaction.reply({ 
      content: `✅ Added ${targetUser.tag}!\n\n**They should:**\n1. Go to http://localhost:${WEB_PORT}\n2. Click "User Login"\n3. Username: ${targetUser.username}\n4. Password: ${tempPassword}\n\n⚠️ Tell them to change password after first login!`, 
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
    users.delete(targetUser.id);
    userBridges.delete(targetUser.id);
    sessions.forEach((session, token) => {
      if (session.userId === targetUser.id) {
        sessions.delete(token);
        onlineSessions.delete(token);
      }
    });
    return interaction.reply({ content: `✅ Removed ${targetUser.tag}!`, ephemeral: true });
  }

  if (cmdName === 'listusers') {
    if (userId !== OWNER_ID) {
      return interaction.reply({ content: '❌ Only owner can view this!', ephemeral: true });
    }
    let userList = '';
    users.forEach((user) => {
      const bridge = userBridges.get(user.userId);
      const status = bridge && bridge.lastPoll && (Date.now() - bridge.lastPoll < 5000) ? '🟢' : '🔴';
      userList += `${status} ${user.username} (${user.role})\n`;
    });
    return interaction.reply({ content: `**Authorized Users:**\n${userList}`, ephemeral: true });
  }

  // Check authorization for Studio commands
  if (!users.has(userId)) {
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
    
    const checkResult = setInterval(() => {
      if (bridge.commandResults.has(commandId)) {
        clearInterval(checkResult);
        clearTimeout(timeout);
        
        const result = bridge.commandResults.get(commandId);
        bridge.commandResults.delete(commandId);
        
        if (result.success) {
          let description = `\`\`\`\n${result.result || 'Success'}\n\`\`\``;
          interaction.editReply({
            embeds: [{
              title: '✅ Command Executed',
              description: description,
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

webApp.get('/api/get-bridge', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  
  try {
    const decryptedToken = decrypt(token);
    const session = sessions.get(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const bridge = getUserBridge(session.userId);
    const bridgeUrl = `http://localhost:${WEB_PORT}/bridge/${session.userId}`;
    
    res.json({ 
      success: true, 
      url: bridgeUrl,
      pluginUrl: bridgeUrl
    });
  } catch (err) {
    res.json({ success: false, error: 'Failed to get bridge' });
  }
});

webApp.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  
  if (!username || !password) {
    return res.json({ success: false, error: 'Username and password required' });
  }

  let foundUser = null;
  users.forEach((user) => {
    if (user.username === username && user.passwordHash === hash(password)) {
      foundUser = user;
    }
  });

  if (!foundUser) {
    return res.json({ success: false, error: 'Invalid username or password' });
  }

  getUserBridge(foundUser.userId);

  const sessionToken = crypto.randomBytes(32).toString('hex');
  const encryptedToken = encrypt(sessionToken);
  
  sessions.set(sessionToken, {
    userId: foundUser.userId,
    username: foundUser.username,
    role: foundUser.role,
    createdAt: Date.now(),
    canChangePassword: foundUser.role === 'owner' || foundUser.needsPasswordChange
  });

  onlineSessions.set(sessionToken, {
    userId: foundUser.userId,
    username: foundUser.username,
    role: foundUser.role,
    loginTime: Date.now()
  });

  res.json({ success: true, token: encryptedToken, user: foundUser.username, role: foundUser.role });
});

webApp.post('/api/change-password', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  
  try {
    const decryptedToken = decrypt(token);
    const session = sessions.get(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const { oldPassword, newPassword } = req.body;
    const user = Array.from(users.values()).find(u => u.userId === session.userId);

    if (!user) {
      return res.json({ success: false, error: 'User not found' });
    }

    if (user.passwordHash !== hash(oldPassword)) {
      return res.json({ success: false, error: 'Old password incorrect' });
    }

    if (!newPassword || newPassword.length < 6) {
      return res.json({ success: false, error: 'New password must be 6+ characters' });
    }

    user.passwordHash = hash(newPassword);
    user.needsPasswordChange = false;

    res.json({ success: true, message: 'Password changed!' });
  } catch (err) {
    res.json({ success: false, error: 'Invalid session' });
  }
});

webApp.post('/api/upload-profile', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  
  try {
    const decryptedToken = decrypt(token);
    const session = sessions.get(decryptedToken);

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

    const user = Array.from(users.values()).find(u => u.userId === session.userId);
    if (!user) {  
      return res.json({ success: false, error: 'User not found' });
    }

    const fileName = `${user.userId}_${Date.now()}`;
    const filePath = path.join(uploadsDir, fileName);
    
    fs.writeFileSync(filePath, buffer);

    if (user.profilePicture) {
      const oldPath = path.join(uploadsDir, user.profilePicture);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    }

    user.profilePicture = fileName;

    res.json({ success: true, message: 'Profile picture updated!', picture: `/uploads/${fileName}` });
  } catch (err) {
    res.json({ success: false, error: 'Upload failed' });
  }
});

webApp.get('/api/online-users', (req, res) => {
  const onlineList = Array.from(onlineSessions.values()).map(session => {
    const user = Array.from(users.values()).find(u => u.userId === session.userId);
    return {
      username: session.username,
      role: session.role,
      picture: user?.profilePicture ? `/uploads/${user.profilePicture}` : null,
      isTyping: typingUsers.has(session.userId)
    };
  });

  res.json({ success: true, users: onlineList });
});

webApp.post('/api/send-message', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  
  try {
    const decryptedToken = decrypt(token);
    const session = sessions.get(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const { message } = req.body;
    if (!message || message.trim().length === 0) {
      return res.json({ success: false, error: 'Empty message' });
    }

    const user = Array.from(users.values()).find(u => u.userId === session.userId);

    const chatMsg = {
      id: crypto.randomBytes(8).toString('hex'),
      username: session.username,
      userId: session.userId,
      message: message.substring(0, 500),
      timestamp: Date.now(),
      picture: user?.profilePicture ? `/uploads/${user.profilePicture}` : null
    };

    chatMessages.push(chatMsg);
    if (chatMessages.length > 100) chatMessages.shift();

    res.json({ success: true, message: chatMsg });
  } catch (err) {
    res.json({ success: false, error: 'Failed to send message' });
  }
});

webApp.get('/api/messages', (req, res) => {
  res.json({ success: true, messages: chatMessages });
});

webApp.post('/api/typing', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  
  try {
    const decryptedToken = decrypt(token);
    const session = sessions.get(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const { isTyping } = req.body;
    
    if (isTyping) {
      typingUsers.add(session.userId);
    } else {
      typingUsers.delete(session.userId);
    }

    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: 'Failed to update typing status' });
  }
});

webApp.get('/api/user', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  
  try {
    const decryptedToken = decrypt(token);
    const session = sessions.get(decryptedToken);

    if (!session) {
      return res.json({ success: false, error: 'Unauthorized' });
    }

    const user = Array.from(users.values()).find(u => u.userId === session.userId);
    
    res.json({ 
      success: true, 
      user: {
        ...session,
        picture: user?.profilePicture ? `/uploads/${user.profilePicture}` : null
      }
    });
  } catch (err) {
    res.json({ success: false, error: 'Invalid session' });
  }
});

webApp.post('/api/logout', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  
  try {
    const decryptedToken = decrypt(token);
    sessions.delete(decryptedToken);
    onlineSessions.delete(decryptedToken);
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: 'Logout failed' });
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
    label { display: block; margin-bottom: 8px; color: #333; font-weight: 500; }
    input, textarea {
      width: 100%; padding: 12px; border: 2px solid #eee; border-radius: 6px;
      font-size: 14px; transition: border-color 0.3s;
    }
    input:focus, textarea:focus { outline: none; border-color: #667eea; }
    button {
      width: 100%; padding: 12px; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white; border: none; border-radius: 6px; font-size: 16px; font-weight: 600;
      cursor: pointer; transition: transform 0.2s;
    }
    button:hover { transform: translateY(-2px); }
    .error {
      color: #e74c3c; margin-top: 10px; padding: 10px; background: #ffe6e6;
      border-radius: 6px; display: none; font-size: 13px;
    }
    .error.show { display: block; }
    .success {
      color: #27ae60; padding: 10px; background: #e8f8e8; border-radius: 6px;
      display: none; margin-top: 10px; font-size: 13px;
    }
    .success.show { display: block; }
    .sidebar { background: #f5f5f5; border-radius: 8px; padding: 20px; height: fit-content; }
    .section-title {
      font-size: 12px; color: #999; text-transform: uppercase; font-weight: 700;
      margin-bottom: 15px; letter-spacing: 0.5px;
    }
    .nav-btn {
      display: block; width: 100%; padding: 12px; background: white; color: #333;
      border: 2px solid transparent; border-radius: 6px; margin-bottom: 8px; cursor: pointer;
      text-align: left; transition: all 0.3s; font-size: 14px;
    }
    .nav-btn:hover { background: #e8e8e8; }
    .nav-btn.active { background: #667eea; color: white; border-color: #667eea; }
    .main-content { background: #f5f5f5; border-radius: 8px; padding: 20px; }
    .section { display: none; }
    .section.active { display: block; }
    .profile-section { background: white; border-radius: 8px; padding: 20px; text-align: center; }
    .profile-pic {
      width: 80px; height: 80px; border-radius: 50%; background: #ddd;
      margin: 0 auto 15px; overflow: hidden; object-fit: cover;
    }
    .profile-name { font-weight: 600; font-size: 16px; margin-bottom: 10px; }
    .file-input-label {
      display: block; padding: 10px; background: #667eea; color: white;
      border-radius: 6px; cursor: pointer; font-size: 13px; margin-bottom: 10px;
    }
    .file-input-label:hover { background: #5568d3; }
    #fileInput { display: none; }
    .bridge-info {
      font-size: 12px; color: #666; margin-top: 15px; padding: 15px;
      background: #f0f0f0; border-radius: 6px; font-family: monospace; line-height: 1.8;
    }
    .status-indicator {
      display: flex; align-items: center; padding: 15px; background: #f9f9f9;
      border-radius: 6px; margin-bottom: 15px;
    }
    .status-dot-large {
      width: 12px; height: 12px; border-radius: 50%; margin-right: 10px;
    }
    .status-connected { background: #27ae60; }
    .status-disconnected { background: #e74c3c; }
    .online-users { background: white; border-radius: 8px; padding: 15px; }
    .user-item {
      display: flex; align-items: center; padding: 12px; background: #f9f9f9;
      border-radius: 6px; margin-bottom: 10px;
    }
    .user-avatar {
      width: 40px; height: 40px; border-radius: 50%; background: #ddd;
      margin-right: 12px; overflow: hidden; object-fit: cover;
    }
    .user-info { flex: 1; }
    .user-name { font-weight: 600; font-size: 14px; color: #333; }
    .user-role { font-size: 12px; color: #999; }
    .typing { font-size: 11px; color: #667eea; font-style: italic; margin-top: 2px; }
    .status-dot {
      width: 8px; height: 8px; background: #27ae60; border-radius: 50%;
      display: inline-block; margin-right: 8px;
    }
    .chat-container {
      background: white; border-radius: 8px; display: flex;
      flex-direction: column; height: 500px;
    }
    .messages-box {
      flex: 1; overflow-y: auto; padding: 20px; border-bottom: 2px solid #eee;
    }
    .message { display: flex; margin-bottom: 15px; align-items: flex-end; }
    .message-avatar {
      width: 32px; height: 32px; border-radius: 50%; background: #ddd;
      margin-right: 10px; overflow: hidden; flex-shrink: 0; object-fit: cover;
    }
    .message-content { flex: 1; }
    .message-header { font-size: 12px; color: #999; margin-bottom: 4px; }
    .message-text {
      background: #f0f0f0; padding: 10px 12px; border-radius: 6px;
      word-wrap: break-word; font-size: 14px; color: #333;
    }
    .message-input-area { padding: 15px; display: flex; gap: 10px; }
    .message-input {
      flex: 1; padding: 10px 12px; border: 2px solid #eee; border-radius: 6px;
      font-size: 14px; resize: none; max-height: 80px;
    }
    .message-input:focus { outline: none; border-color: #667eea; }
    .send-btn { width: auto; padding: 10px 20px; height: fit-content; }
    .code-box {
      background: #2d2d2d; color: #f8f8f2; padding: 15px; border-radius: 6px;
      font-family: 'Courier New', monospace; font-size: 12px; overflow-x: auto;
      margin: 10px 0; max-height: 400px; overflow-y: auto;
    }
  </style>
</head>
<body>

<div class="login-container active" id="loginContainer">
  <h1>🔐 Studio Bot</h1>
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
    <button type="submit">Login</button>
    <div class="error" id="userError"></div>
  </form>
  <form class="login-form" id="ownerLoginForm" onsubmit="ownerLogin(event)">
    <div class="form-group">
      <label>Owner Password</label>
      <input type="password" id="ownerPassword" placeholder="Enter owner password" required>
    </div>
    <button type="submit">Login</button>
    <div class="error" id="ownerError"></div>
  </form>
</div>

<div class="dashboard-container" id="dashboardContainer">
  <div class="sidebar">
    <div class="section-title">Navigation</div>
    <button class="nav-btn active" onclick="switchSection('profile')">👤 Profile</button>
    <button class="nav-btn" onclick="switchSection('settings')">⚙️ Settings</button>
    <button class="nav-btn" onclick="switchSection('bridge')">🌉 Bridge Setup</button>
    <button class="nav-btn" onclick="switchSection('admin')" id="adminBtn" style="display: none;">🔧 Admin</button>
    <div style="margin-top: 30px; padding-top: 20px; border-top: 2px solid #ddd;">
      <button class="nav-btn" onclick="logout()" style="background: #e74c3c; color: white; margin-top: 10px;">🚪 Logout</button>
    </div>
  </div>

  <div class="main-content">
    <div class="section active" id="profileSection">
      <h2>Profile</h2>
      <div class="profile-section">
        <img id="profilePic" class="profile-pic" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ccircle cx='50' cy='50' r='50' fill='%23ddd'/%3E%3Ccircle cx='50' cy='35' r='15' fill='%23999'/%3E%3Cellipse cx='50' cy='70' rx='25' ry='20' fill='%23999'/%3E%3C/svg%3E" alt="Profile">
        <div class="profile-name" id="profileName"></div>
        <label class="file-input-label" for="fileInput">📸 Change Picture (max 55MB)</label>
        <input type="file" id="fileInput" accept="image/*" onchange="uploadProfile()">
        <div class="success" id="uploadSuccess"></div>
        <div class="error" id="uploadError"></div>
      </div>
    </div>

    <div class="section" id="settingsSection">
      <h2>Change Password</h2>
      <div class="form-group">
        <label>Current Password</label>
        <input type="password" id="oldPass" placeholder="Enter current password">
      </div>
      <div class="form-group">
        <label>New Password</label>
        <input type="password" id="newPass" placeholder="Enter new password (6+ chars)">
      </div>
      <button onclick="changePassword()" style="width: 200px;">Update Password</button>
      <div class="success" id="passSuccess"></div>
      <div class="error" id="passError"></div>
    </div>

    <div class="section" id="bridgeSection">
      <h2>🌉 Studio Bridge Setup</h2>
      <p style="font-size: 13px; color: #666; margin-bottom: 15px;">
        Your personal bridge is automatically configured! Just install the plugin in Roblox Studio.
      </p>
      
      <div class="status-indicator">
        <span class="status-dot-large status-disconnected" id="bridgeStatusDot"></span>
        <div>
          <div style="font-weight: 600; font-size: 14px;" id="bridgeStatusText">Studio Not Connected</div>
          <div style="font-size: 12px; color: #999;">Install the plugin below to connect</div>
        </div>
      </div>

      <button onclick="testBridge()" style="width: 200px; background: #3498db;">🔍 Check Connection</button>
      <div class="success" id="bridgeSuccess"></div>
      <div class="error" id="bridgeError"></div>

      <div class="bridge-info">
        <strong>📝 Quick Setup (3 Steps):</strong><br><br>
        
        <strong>Step 1:</strong> Copy your plugin code below<br>
        <strong>Step 2:</strong> Open Roblox Studio → Plugins → Insert new Script<br>
        <strong>Step 3:</strong> Paste code → Enable HTTP in Game Settings<br><br>
        
        <button onclick="copyPluginCode()" style="width: auto; padding: 8px 15px; font-size: 13px;">
          📋 Copy Plugin Code
        </button>
        
        <div class="code-box" id="pluginCodeBox" style="margin-top: 10px;">
          Loading your plugin code...
        </div>
        
        <div style="margin-top: 15px; padding: 10px; background: #fff3cd; border-radius: 6px; border-left: 4px solid #ffc107;">
          <strong>⚠️ Important:</strong> Enable HTTP requests in Studio:<br>
          Home → Game Settings → Security → ✅ Allow HTTP Requests
        </div>
      </div>
    </div>

    <div class="section" id="adminSection">
      <h2>🔧 Admin Controls</h2>
      <p style="font-size: 13px; color: #666; margin-bottom: 15px;">
        Manage bot users through Discord slash commands:
      </p>
      <div style="background: #f0f0f0; padding: 12px; border-radius: 6px; font-family: monospace; font-size: 12px; line-height: 1.8;">
        <strong>/adduser</strong> @user password - Add new user<br>
        <strong>/removeuser</strong> @user - Remove user access<br>
        <strong>/listusers</strong> - View all authorized users
      </div>
      <div style="margin-top: 20px; padding: 15px; background: #fff3cd; border-radius: 6px; border-left: 4px solid #ffc107;">
        <strong>⚠️ Owner Only</strong><br>
        <p style="font-size: 13px; color: #856404; margin-top: 5px;">
          Only the bot owner can manage user permissions.
        </p>
      </div>
    </div>
  </div>

  <div style="display: flex; flex-direction: column; gap: 20px;">
    <div class="online-users">
      <h2>🟢 Online Users</h2>
      <div id="onlineUsersList"></div>
    </div>
    <div class="chat-container">
      <div class="messages-box" id="messagesBox"></div>
      <div class="message-input-area">
        <textarea class="message-input" id="messageInput" placeholder="Type a message..." maxlength="500"></textarea>
        <button class="send-btn" onclick="sendMessage()">Send</button>
      </div>
    </div>
  </div>
</div>

<script>
  let currentToken = null;
  let currentUser = null;
  let currentRole = null;
  let pollInterval = null;
  let bridgeCheckInterval = null;
  let pluginCode = '';

  function switchLoginTab(tab) {
    document.querySelectorAll('.login-tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.login-form').forEach(f => f.classList.remove('active'));
    event.target.classList.add('active');
    document.getElementById(tab === 'user' ? 'userLoginForm' : 'ownerLoginForm').classList.add('active');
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
    pollUpdates();
    pollInterval = setInterval(pollUpdates, 1000);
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
local RunService = game:GetService("RunService")

pcall(function()
	plugin:Activate(true)
end)

local BRIDGE_URL = "\${data.pluginUrl}"
local POLL_INTERVAL = 2

local running = true

-- Helper function to get instance from path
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

-- Command handlers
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
		return false, "Script not found or not a script"
	end
	return true, instance.Source
end

commands.viewdatamodel = function(options)
	local function buildTree(parent, indent)
		local result = ""
		for _, child in ipairs(parent:GetChildren()) do
			result = result .. string.rep("  ", indent) .. child.Name .. " (" .. child.ClassName .. ")\\\\n"
		end
		return result
	end
	return true, buildTree(game, 0)
end

commands.execute = function(options)
	local func, err = loadstring(options.code)
	if not func then
		return false, "Syntax error: " .. tostring(err)
	end
	local success, result = pcall(func)
	if success then
		return true, tostring(result or "Executed successfully")
	else
		return false, "Runtime error: " .. tostring(result)
	end
end

commands.getchildren = function(options)
	local instance = getInstanceFromPath(options.path)
	if not instance then
		return false, "Instance not found"
	end
	local children = ""
	for _, child in ipairs(instance:GetChildren()) do
		children = children .. child.Name .. " (" .. child.ClassName .. ")\\\\n"
	end
	return true, children
end

commands.modifyscript = function(options)
	local instance = getInstanceFromPath(options.path)
	if not instance or not instance:IsA("LuaSourceContainer") then
		return false, "Script not found"
	end
	local lines = string.split(instance.Source, "\\\\n")
	if options.line < 1 or options.line > #lines then
		return false, "Line number out of range"
	end
	lines[options.line] = options.newcode
	instance.Source = table.concat(lines, "\\\\n")
	return true, "Modified line " .. options.line
end

commands.addline = function(options)
	local instance = getInstanceFromPath(options.path)
	if not instance or not instance:IsA("LuaSourceContainer") then
		return false, "Script not found"
	end
	local lines = string.split(instance.Source, "\\\\n")
	table.insert(lines, options.line, options.code)
	instance.Source = table.concat(lines, "\\\\n")
	return true, "Added line at " .. options.line
end

commands.deleteline = function(options)
	local instance = getInstanceFromPath(options.path)
	if not instance or not instance:IsA("LuaSourceContainer") then
		return false, "Script not found"
	end
	local lines = string.split(instance.Source, "\\\\n")
	if options.line < 1 or options.line > #lines then
		return false, "Line number out of range"
	end
	table.remove(lines, options.line)
	instance.Source = table.concat(lines, "\\\\n")
	return true, "Deleted line " .. options.line
end

task.spawn(function()
	print("[DISCORD BOT] 🚀 Plugin started!")
	print("[DISCORD BOT] 🌉 Bridge URL: " .. BRIDGE_URL)
	
	while running do
		local success, response = pcall(function()
			return HttpService:PostAsync(
				BRIDGE_URL .. "/poll",
				"{}",
				Enum.HttpContentType.ApplicationJson
			)
		end)

		if success then
			local data = HttpService:JSONDecode(response)
			if data.command then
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
			end
		else
			warn("[DISCORD BOT] Connection error: " .. tostring(response))
		end

		task.wait(POLL_INTERVAL)
	end
end)

plugin.Unloading:Connect(function()
	running = false
	print("[DISCORD BOT] 🛑 Plugin stopped")
end)

print("[DISCORD BOT] ✅ Ready!")\`;
        
        document.getElementById('pluginCodeBox').textContent = pluginCode;
      }
    } catch (err) {
      console.error(err);
    }
  }

  function copyPluginCode() {
    navigator.clipboard.writeText(pluginCode).then(() => {
      const successEl = document.getElementById('bridgeSuccess');
      successEl.textContent = '✅ Plugin code copied! Now paste it in Roblox Studio';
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
            updateBridgeStatus(true);
          } else {
            errorEl.textContent = '⚠️ Bridge is online but Studio not connected yet';
            updateBridgeStatus(false);
          }
          successEl.classList.add('show');
        }
      }
    } catch (err) {
      errorEl.textContent = '❌ Install the plugin in Studio to connect';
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
      text.textContent = 'Studio Connected ✅';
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

    if (file.size > 1024 * 1024) {
      errorEl.textContent = 'File too large (max 55MB)';
      errorEl.classList.add('show');
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
      const base64 = e.target.result.split(',')[1];
      try {
        const res = await fetch('/api/upload-profile', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + currentToken
          },
          body: JSON.stringify({ file: base64 })
        });
        const data = await res.json();
        if (data.success) {
          document.getElementById('profilePic').src = data.picture + '?t=' + Date.now();
          successEl.textContent = data.message;
          successEl.classList.add('show');
          document.getElementById('fileInput').value = '';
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
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + currentToken
        },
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
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + currentToken
        },
        body: JSON.stringify({ message })
      });
      input.value = '';
      await fetch('/api/typing', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + currentToken
        },
        body: JSON.stringify({ isTyping: false })
      });
    } catch (err) {
      console.error(err);
    }
  }

  async function pollUpdates() {
    try {
      const onlineRes = await fetch('/api/online-users');
      const onlineData = await onlineRes.json();
      if (onlineData.success) {
        updateOnlineUsers(onlineData.users);
      }

      const messagesRes = await fetch('/api/messages');
      const messagesData = await messagesRes.json();
      if (messagesData.success) {
        updateMessages(messagesData.messages);
      }
    } catch (err) {
      console.error(err);
    }
  }

  function updateOnlineUsers(users) {
    const list = document.getElementById('onlineUsersList');
    if (users.length === 0) {
      list.innerHTML = '<div style="text-align: center; color: #999; padding: 20px;">No users online</div>';
      return;
    }
    list.innerHTML = users.map(user => \`
      <div class="user-item">
        <img class="user-avatar" src="\${user.picture || 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22%3E%3Ccircle cx=%2250%22 cy=%2250%22 r=%2250%22 fill=%22%23ddd%22/%3E%3Ccircle cx=%2250%22 cy=%2235%22 r=%2215%22 fill=%22%23999%22/%3E%3Cellipse cx=%2750%22 cy=%2270%22 rx=%2225%22 ry=%2220%22 fill=%22%23999%22/%3E%3C/svg%3E'}" alt="\${user.username}">
        <div class="user-info">
          <div class="user-name"><span class="status-dot"></span>\${user.username}</div>
          <div class="user-role">\${user.role}</div>
          \${user.isTyping ? '<div class="typing">typing...</div>' : ''}
        </div>
      </div>
    \`).join('');
  }

  function updateMessages(messages) {
    const box = document.getElementById('messagesBox');
    if (messages.length === 0) {
      box.innerHTML = '<div style="text-align: center; color: #999; padding: 20px;">No messages yet</div>';
      return;
    }
    box.innerHTML = messages.map(msg => \`
      <div class="message">
        <img class="message-avatar" src="\${msg.picture || 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22%3E%3Ccircle cx=%2750%22 cy=%2750%22 r=%2750%22 fill=%22%23ddd%22/%3E%3Ccircle cx=%2750%22 cy=%2735%22 r=%2715%22 fill=%22%23999%22/%3E%3Cellipse cx=%2750%22 cy=%2770%22 rx=%2725%22 ry=%2720%22 fill=%22%23999%22/%3E%3C/svg%3E'}" alt="\${msg.username}">
        <div class="message-content">
          <div class="message-header">\${msg.username}</div>
          <div class="message-text">\${msg.message}</div>
        </div>
      </div>
    \`).join('');
    box.scrollTop = box.scrollHeight;
  }

  const messageInput = document.getElementById('messageInput');
  messageInput.addEventListener('input', () => {
    fetch('/api/typing', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + currentToken
      },
      body: JSON.stringify({ isTyping: messageInput.value.length > 0 })
    }).catch(err => console.error(err));
  });

  messageInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  function logout() {
    clearInterval(pollInterval);
    clearInterval(bridgeCheckInterval);
    fetch('/api/logout', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + currentToken }
    }).catch(err => console.error(err));

    currentToken = null;
    currentUser = null;
    document.getElementById('dashboardContainer').classList.remove('active');
    document.getElementById('loginContainer').classList.add('active');
  }
</script>

</body>
</html>`;

webApp.listen(WEB_PORT, () => {
  console.log(`🌐 Web dashboard: http://localhost:${WEB_PORT}`);
  console.log(`🔒 Sessions encrypted with AES-256`);
  console.log(`🌉 Built-in bridge system active`);
});

client.login(DISCORD_TOKEN);