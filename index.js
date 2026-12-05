const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const axios = require('axios');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

// Health Check - Render ko batayega server zinda hai
app.get('/', (req, res) => {
  res.json({ 
    status: 'AdPulse AI is LIVE!',
    message: 'Dropshipping Sales & Ad Command Center',
    time: new Date().toISOString()
  });
});

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

// MongoDB Connect (agar MONGO_URI hai to)
if (process.env.MONGO_URI) {
  mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('MongoDB Connected'))
    .catch(err => console.log('MongoDB Error:', err.message));
}

// Cron Endpoint - Daily Auto Task
app.get('/api/cron/daily', (req, res) => {
  const secret = req.headers['x-cron-secret'] || req.query.secret;
  if (secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  res.json({ success: true, message: 'Daily cron executed', date: new Date().toISOString() });
});

// Test API
app.get('/api/test', (req, res) => {
  res.json({ success: true, data: 'AdPulse API Working!' });
});

app.listen(PORT, () => {
  console.log(`AdPulse AI running on port ${PORT}`);
});
