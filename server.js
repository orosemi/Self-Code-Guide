const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

let pendingCommand = null;
let commandResults = new Map();
let commandIdCounter = 0;
let lastStudioPoll = null;
let commandHistory = [];

// Endpoint for Discord bot to send commands
app.post('/command', async (req, res) => {
  const commandId = ++commandIdCounter;
  
  pendingCommand = {
    id: commandId,
    command: req.body,
    timestamp: Date.now()
  };
  
  console.log(`[COMMAND ${commandId}] Received from Discord:`, req.body.command);
  
  // Set timeout for Studio response
  const timeout = setTimeout(() => {
    if (!commandResults.has(commandId)) {
      commandResults.set(commandId, {
        success: false,
        error: 'Studio connection timeout (8s) - Make sure Studio plugin is running'
      });
      console.log(`[COMMAND ${commandId}] ⏱️ Timeout - Studio didn't respond`);
    }
  }, 8000);
  
  // Poll for result from Studio
  const checkResult = setInterval(() => {
    if (commandResults.has(commandId)) {
      clearInterval(checkResult);
      clearTimeout(timeout);
      
      const result = commandResults.get(commandId);
      commandResults.delete(commandId);
      
      // Store in history
      commandHistory.push({
        id: commandId,
        command: req.body.command,
        result: result,
        timestamp: Date.now()
      });
      
      // Keep only last 50 commands
      if (commandHistory.length > 50) {
        commandHistory.shift();
      }
      
      console.log(`[COMMAND ${commandId}] ✅ Completed:`, result.success ? 'Success' : 'Failed');
      res.json(result);
    }
  }, 100);
});

// Endpoint for Studio to poll for commands
app.get('/poll', (req, res) => {
  lastStudioPoll = Date.now();
  
  if (pendingCommand) {
    const cmd = pendingCommand;
    pendingCommand = null;
    console.log(`[POLL] 📤 Sending command ${cmd.id} to Studio`);
    res.json(cmd);
  } else {
    res.json({});
  }
});

// Endpoint for Studio to send results back
app.post('/result', (req, res) => {
  const { id, success, result, image } = req.body;
  
  console.log(`[RESULT ${id}] 📥 Received from Studio:`, success ? 'Success' : 'Failed');
  
  commandResults.set(id, { 
    success, 
    result: result || 'No output',
    image 
  });
  
  res.json({ received: true });
});

// Health check endpoint for dashboard
app.get('/health', (req, res) => {
  const isStudioConnected = lastStudioPoll && (Date.now() - lastStudioPoll < 5000);
  
  res.json({ 
    status: 'running',
    studioConnected: isStudioConnected,
    lastStudioPoll: lastStudioPoll ? new Date(lastStudioPoll).toISOString() : null,
    pendingCommands: pendingCommand ? 1 : 0,
    waitingResults: commandResults.size,
    totalCommandsProcessed: commandIdCounter,
    uptime: process.uptime()
  });
});

// Stats endpoint
app.get('/stats', (req, res) => {
  res.json({
    totalCommands: commandIdCounter,
    recentCommands: commandHistory.slice(-10),
    pendingCommand: pendingCommand ? {
      id: pendingCommand.id,
      command: pendingCommand.command.command,
      waitTime: Date.now() - pendingCommand.timestamp
    } : null,
    studioStatus: lastStudioPoll && (Date.now() - lastStudioPoll < 5000) ? 'online' : 'offline'
  });
});

// Clear history endpoint
app.post('/clear-history', (req, res) => {
  commandHistory = [];
  res.json({ success: true, message: 'History cleared' });
});

// Configuration
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || 'localhost';

app.listen(PORT, HOST, () => {
  console.log('╔════════════════════════════════════════╗');
  console.log('║   Studio Bot Bridge Server Started    ║');
  console.log('╚════════════════════════════════════════╝');
  console.log(`\n🌉 Bridge URL: http://${HOST}:${PORT}`);
  console.log(`📡 Ready to relay commands between Discord and Roblox Studio`);
  console.log(`\n💡 Endpoints:`);
  console.log(`   POST /command - Discord bot sends commands here`);
  console.log(`   GET  /poll    - Studio polls for commands here`);
  console.log(`   POST /result  - Studio sends results here`);
  console.log(`   GET  /health  - Health check endpoint`);
  console.log(`   GET  /stats   - View command statistics`);
  console.log(`\n⏳ Waiting for Studio plugin to connect...\n`);
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n👋 Bridge server shutting down...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n👋 Bridge server shutting down...');
  process.exit(0);
});
