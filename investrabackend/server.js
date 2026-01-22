require('dotenv').config();
const express = require('express');
const { Resend } = require('resend');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();

// CORS - allows everything locally (safe for dev with Live Server)
app.use(cors());

app.use(express.json());

// Security Headers – added here for better trust & protection
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');

  // Content-Security-Policy – tuned for your site (Font Awesome, images, etc.)
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' https://kit.fontawesome.com https://cdnjs.cloudflare.com; " +
    "style-src 'self' 'unsafe-inline' https://kit.fontawesome.com https://fonts.googleapis.com; " +
    "font-src 'self' https://kit.fontawesome.com https://fonts.gstatic.com; " +
    "img-src 'self' data: https://*; " +
    "connect-src 'self' https://*; " +
    "frame-ancestors 'none';"
  );

  next();
});

// Create required folders
if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');
if (!fs.existsSync('data')) fs.mkdirSync('data');

const USERS_FILE = './data/users.json';

// Load users
let users = [];
if (fs.existsSync(USERS_FILE)) {
  try {
    const data = fs.readFileSync(USERS_FILE, 'utf8');
    users = JSON.parse(data);
    console.log(`Loaded ${users.length} users from database`);
  } catch (err) {
    console.error('Failed to load users, starting fresh');
    users = [];
  }
} else {
  console.log('No user database found, starting fresh');
}

// Migration: Ensure arrays and fields exist
users.forEach(user => {
  if (!user.dashboardData) return;

  if (!Array.isArray(user.dashboardData.deposits)) user.dashboardData.deposits = [];
  if (!Array.isArray(user.dashboardData.investments)) user.dashboardData.investments = [];
  if (!Array.isArray(user.dashboardData.transfers)) user.dashboardData.transfers = [];
  if (!Array.isArray(user.dashboardData.withdrawals)) user.dashboardData.withdrawals = [];
  if (!Array.isArray(user.dashboardData.notifications)) user.dashboardData.notifications = [];

  if (!user.dashboardData.kyc) {
    user.dashboardData.kyc = { status: 'none', details: {}, documents: [] };
  }

  // Migrate legacy totalDeposit
  if (user.dashboardData.totalDeposit > 0 && user.dashboardData.deposits.length === 0) {
    console.log(`Migrating legacy deposit for ${user.email}: $${user.dashboardData.totalDeposit}`);
    user.dashboardData.deposits.push({
      amount: user.dashboardData.totalDeposit,
      mainCredited: user.dashboardData.totalDeposit,
      profitCredited: 0,
      method: 'Legacy Deposit (Migrated)',
      date: user.registeredAt || new Date().toISOString(),
      status: 'approved',
      proof: null
    });
  }
});

function saveUsers() {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
    console.log('Users saved to database');
  } catch (err) {
    console.error('Failed to save users:', err);
  }
}

saveUsers();

// Serve static uploads
app.use('/uploads', express.static('uploads'));

// Multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

// Resend email client
const resend = new Resend(process.env.RESEND_API_KEY);

// Admin email ← CHANGED TO YOUR PERSONAL EMAIL
const ADMIN_EMAIL = 's626729rise@gmail.com';

// Dynamic BASE_URL (prevents blank pages / broken links)
const BASE_URL = process.env.APP_URL || 'http://localhost:5500';

// Verified sender email
const FROM_EMAIL = 'Investra <team@mail.investra.it.com>';

function findUserByEmail(email) {
  return users.find(u => u.email.toLowerCase() === email.toLowerCase());
}

function findUserByReferralCode(code) {
  return users.find(u => u.dashboardData.referralCode === code.toUpperCase());
}

// Plan rates & durations
const PLAN_RATES = {
  'BRONZE': 0.0125,
  'SILVER': 0.0175,
  'GOLD': 0.0225,
  'PLATINUM': 0.0275
};

const PLAN_DURATION = {
  'BRONZE': 7,
  'SILVER': 30,
  'GOLD': 60,
  'PLATINUM': 90
};

// Add notification helper
function addNotification(user, title, message, type = 'info') {
  if (!user.dashboardData.notifications) user.dashboardData.notifications = [];
  user.dashboardData.notifications.push({
    id: Date.now(),
    title,
    message,
    time: new Date().toISOString(),
    type,
    read: false
  });
}

// Email sender helper
async function sendEmail(to, subject, html, text = '') {
  try {
    const result = await resend.emails.send({
      from: FROM_EMAIL,
      to: [to],
      subject,
      html,
      text: text || html.replace(/<[^>]*>/g, ' '),
      reply_to: 'support@mail.investra.it.com'
    });
    console.log(`Email sent to ${to}: ${subject} | ID: ${result.id}`);
    return result;
  } catch (err) {
    console.error(`Email send failed to ${to}:`, err.message);
    if (err.response) console.error('Resend error details:', JSON.stringify(err.response.data, null, 2));
    throw err;
  }
}

// Health check
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'healthy' });
});

// Register
app.post('/register', async (req, res) => {
  let { username, email, password, invite } = req.body;

  email = email.toLowerCase().trim();

  if (findUserByEmail(email)) {
    return res.json({ success: false, message: 'Email already exists' });
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  const referralCode = Math.random().toString(36).substring(2, 10).toUpperCase();

  // Secure verification token + expiration
  const verificationToken = crypto.randomBytes(32).toString('hex');
  const verificationExpires = Date.now() + 24 * 60 * 60 * 1000; // 24 hours

  const newUser = {
    username: username || email.split('@')[0],
    email,
    password: hashedPassword,
    fullName: '',
    phone: '',
    isAdmin: false,
    registeredAt: new Date().toISOString(),
    verificationToken,
    verificationExpires,
    verified: false,
    dashboardData: {
      mainWallet: 0.00,
      profitWallet: 0.00,
      totalDeposit: 0.00,
      totalInvestment: 0.00,
      totalProfit: 0.00,
      totalTransfer: 0.00,
      totalWithdraw: 0.00,
      referralBonus: 0.00,
      depositBonus: 0.00,
      investmentBonus: 0.00,
      totalTransactions: 0,
      totalReferral: 0,
      rank: 1,
      levelName: "New Member",
      referralCode,
      tickets: 0,
      pendingInvestment: 0.00,
      pendingPlan: '',
      pendingDeposit: 0.00,
      pendingMethod: '',
      pendingProof: '',
      investments: [],
      deposits: [],
      transfers: [],
      withdrawals: [],
      notifications: [],
      kyc: { status: 'none', details: {}, documents: [] }
    }
  };

  addNotification(newUser, 'Welcome to Investra!', 'Thank you for joining. Verify your email to start investing!', 'success');

  users.push(newUser);

  // Referral bonus
  if (invite && invite.trim()) {
    const referrer = findUserByReferralCode(invite.trim());
    if (referrer && referrer.email !== email) {
      const bonus = 60.00;
      referrer.dashboardData.mainWallet += bonus;
      referrer.dashboardData.referralBonus += bonus;
      referrer.dashboardData.totalReferral += 1;
      addNotification(referrer, 'Referral Bonus!', `You earned $${bonus} for a new referral!`, 'referral');
    }
  }

  saveUsers();

  // Admin notification ← now sent to your email s626729rise@gmail.com
  await sendEmail(
    ADMIN_EMAIL,
    'New Registration',
    `<p>New user: ${newUser.username} (${email})<br>Referral Code: ${referralCode}${invite ? `<br>Referred by: ${invite}` : ''}</p>`
  );

  // Verification email
  const verifyLink = `${BASE_URL}/verifyemail.html?token=${verificationToken}`;

  await sendEmail(
    email,
    'Verify Your Investra Account',
    `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:30px;background:#0f0f1a;color:white;border-radius:12px;border:2px solid #7c3aed;text-align:center;">
        <h2 style="color:#a855f7;margin-bottom:20px;">Welcome to Investra!</h2>
        <p style="font-size:1.1rem;">Hi ${newUser.username || email.split('@')[0]},</p>
        <p style="font-size:1.1rem;line-height:1.6;">Thank you for joining. To activate your account and start investing, please verify your email:</p>
        <p style="margin:40px 0;">
          <a href="${verifyLink}" 
             style="display:inline-block;background:linear-gradient(to right,#7c3aed,#a855f7);color:white;padding:16px 40px;text-decoration:none;border-radius:50px;font-size:1.2rem;font-weight:bold;">
            Verify My Email
          </a>
        </p>
        <p style="font-size:1rem;opacity:0.9;">This link expires in 24 hours.</p>
        <p style="font-size:1rem;opacity:0.9;">If you didn’t sign up, ignore this email.</p>
        <p style="margin-top:30px;font-size:0.95rem;opacity:0.8;">Best regards,<br>The Investra Team</p>
      </div>
    `,
    `Verify your Investra account: ${verifyLink}\n\nExpires in 24 hours.\n\nIf you didn’t sign up, ignore this.`
  );

  res.json({ success: true, message: 'Registration successful! Check your email (including spam) to verify your account.' });
});

// Verify Email
app.get('/verify-email', (req, res) => {
  const { token } = req.query;

  if (!token) {
    return res.send(`
      <div style="text-align:center;padding:80px 20px;background:#0f0f1a;color:white;min-height:100vh;font-family:Arial;display:flex;flex-direction:column;justify-content:center;align-items:center;">
        <i class="fa-solid fa-times-circle" style="font-size:6rem;color:#ff4757;margin-bottom:1.5rem;"></i>
        <h1 style="font-size:3rem;color:#ff4757;">Invalid Link</h1>
        <p style="font-size:1.4rem;max-width:600px;">No verification token provided.</p>
        <p style="font-size:1.2rem;opacity:0.9;">Use the full link from your email.</p>
      </div>
    `);
  }

  const user = users.find(u => u.verificationToken === token);

  if (!user) {
    return res.send(`
      <div style="text-align:center;padding:80px 20px;background:#0f0f1a;color:white;min-height:100vh;font-family:Arial;display:flex;flex-direction:column;justify-content:center;align-items:center;">
        <i class="fa-solid fa-times-circle" style="font-size:6rem;color:#ff4757;margin-bottom:1.5rem;"></i>
        <h1 style="font-size:3rem;color:#ff4757;">Verification Failed</h1>
        <p style="font-size:1.4rem;max-width:600px;">Token invalid or already used.</p>
        <p style="font-size:1.2rem;opacity:0.9;">Request a new verification email from the registration page.</p>
      </div>
    `);
  }

  // Check expiration
  if (user.verificationExpires && Date.now() > user.verificationExpires) {
    return res.send(`
      <div style="text-align:center;padding:80px 20px;background:#0f0f1a;color:white;min-height:100vh;font-family:Arial;display:flex;flex-direction:column;justify-content:center;align-items:center;">
        <i class="fa-solid fa-clock" style="font-size:6rem;color:#ffd700;margin-bottom:1.5rem;"></i>
        <h1 style="font-size:3rem;color:#ffd700;">Link Expired</h1>
        <p style="font-size:1.4rem;max-width:600px;">This verification link has expired (valid for 24 hours).</p>
        <p style="font-size:1.2rem;opacity:0.9;">Please register again or request a new link.</p>
      </div>
    `);
  }

  // Success
  user.verified = true;
  delete user.verificationToken;
  delete user.verificationExpires;
  saveUsers();

  res.send(`
    <div style="text-align:center;padding:80px 20px;background:#0f0f1a;color:white;min-height:100vh;font-family:Arial;display:flex;flex-direction:column;justify-content:center;align-items:center;">
      <i class="fa-solid fa-check-circle" style="font-size:6rem;color:#00b894;margin-bottom:1.5rem;"></i>
      <h1 style="font-size:3rem;color:#00b894;">Email Verified! 🎉</h1>
      <p style="font-size:1.4rem;margin:30px 0;max-width:600px;">
        Your Investra account is now active and ready for investing.
      </p>
      <p style="font-size:1.2rem;opacity:0.9;">
        Redirecting to login in <span id="countdown">3</span> seconds...
      </p>
      <script>
        let seconds = 3;
        const countdown = document.getElementById('countdown');
        const interval = setInterval(() => {
          seconds--;
          countdown.textContent = seconds;
          if (seconds <= 0) {
            clearInterval(interval);
            window.location.href = '/login.html';
          }
        }, 1000);
      </script>
    </div>
  `);
});

// Login
app.post('/login', async (req, res) => {
  let { email, password } = req.body;
  email = email.toLowerCase().trim();

  let user = findUserByEmail(email);

  if (email === ADMIN_EMAIL) {
    if (!user) {
      const hashedPassword = await bcrypt.hash(password, 10);
      const referralCode = Math.random().toString(36).substring(2, 10).toUpperCase();

      const adminUser = {
        username: 'Admin',
        email: ADMIN_EMAIL,
        password: hashedPassword,
        fullName: 'Platform Administrator',
        phone: '',
        isAdmin: true,
        registeredAt: new Date().toISOString(),
        dashboardData: {
          mainWallet: 0.00,
          profitWallet: 0.00,
          totalDeposit: 0.00,
          totalInvestment: 0.00,
          totalProfit: 0.00,
          totalTransfer: 0.00,
          totalWithdraw: 0.00,
          referralBonus: 0.00,
          depositBonus: 0.00,
          investmentBonus: 0.00,
          totalTransactions: 0,
          totalReferral: 0,
          rank: 10,
          levelName: "Administrator",
          referralCode: referralCode,
          tickets: 0,
          pendingInvestment: 0.00,
          pendingPlan: '',
          pendingDeposit: 0.00,
          pendingMethod: '',
          pendingProof: '',
          investments: [],
          deposits: [],
          transfers: [],
          withdrawals: [],
          notifications: [],
          kyc: {
            status: 'none',
            details: {},
            documents: []
          }
        }
      };

      users.push(adminUser);
      saveUsers();
      console.log('Admin account created automatically');
      user = adminUser;
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.json({ success: false, message: 'Invalid email or password' });
    }

    return res.json({
      success: true,
      username: user.username || 'Admin',
      isAdmin: true
    });
  }

  if (!user) {
    return res.json({ success: false, message: 'Invalid email or password' });
  }

  const isMatch = await bcrypt.compare(password, user.password);
  if (!isMatch) {
    return res.json({ success: false, message: 'Invalid email or password' });
  }

  res.json({
    success: true,
    username: user.username,
    isAdmin: false
  });
});

// Dashboard
app.post('/dashboard', (req, res) => {
  const { email } = req.body;
  const user = findUserByEmail(email);

  if (!user) {
    return res.json({ success: false });
  }

  const d = user.dashboardData;
  const now = Date.now();

  let totalInvested = 0;
  let totalEarnedProfit = 0;

  d.investments.forEach(inv => {
    totalInvested += inv.amount;

    const daysInvested = Math.max(1, Math.floor((now - new Date(inv.startDate)) / (1000 * 60 * 60 * 24)));
    const maxDays = PLAN_DURATION[inv.plan] || 30;
    const earned = inv.amount * PLAN_RATES[inv.plan] * Math.min(daysInvested, maxDays);
    totalEarnedProfit += earned - (inv.withdrawnProfit || 0);
  });

  const profitWallet = totalInvested + totalEarnedProfit;
  const totalBalance = d.mainWallet + profitWallet;

  const depositsForFrontend = (d.deposits || []).map(dep => ({
    ...dep,
    proof: dep.proof ? `${BASE_URL}/uploads/${dep.proof}` : null
  }));

  const kycDocuments = (d.kyc?.documents || []).map(doc => `${BASE_URL}/uploads/${doc}`);

  res.json({
    success: true,
    username: user.username || email.split('@')[0],
    mainWallet: d.mainWallet.toFixed(2),
    profitWallet: profitWallet.toFixed(2),
    totalBalance: totalBalance.toFixed(2),
    totalDeposit: d.totalDeposit.toFixed(2),
    totalInvestment: d.totalInvestment.toFixed(2),
    totalProfit: totalEarnedProfit.toFixed(2),
    totalTransfer: d.totalTransfer.toFixed(2),
    totalWithdraw: d.totalWithdraw.toFixed(2),
    referralBonus: d.referralBonus.toFixed(2),
    depositBonus: d.depositBonus.toFixed(2),
    investmentBonus: d.investmentBonus.toFixed(2),
    totalTransactions: d.totalTransactions,
    totalReferral: d.totalReferral,
    rank: d.rank,
    levelName: d.levelName,
    referralCode: d.referralCode,
    tickets: d.tickets,
    pendingInvestment: d.pendingInvestment.toFixed(2),
    pendingPlan: d.pendingPlan || 'None',
    pendingDeposit: d.pendingDeposit.toFixed(2),
    pendingMethod: d.pendingMethod || 'None',
    pendingProof: d.pendingProof ? `${BASE_URL}/uploads/${d.pendingProof}` : '',
    investments: d.investments,
    deposits: depositsForFrontend,
    transfers: d.transfers || [],
    withdrawals: d.withdrawals || [],
    notifications: d.notifications || [],
    kyc: {
      status: d.kyc?.status || 'none',
      details: d.kyc?.details || {},
      documents: kycDocuments
    }
  });
});

// Mark notifications as read
app.post('/mark-notifications-read', (req, res) => {
  const { email } = req.body;
  const user = findUserByEmail(email);

  if (!user) {
    return res.json({ success: false });
  }

  if (user.dashboardData.notifications) {
    user.dashboardData.notifications.forEach(notif => {
      notif.read = true;
    });
  }

  saveUsers();
  res.json({ success: true });
});

// Approve investment
app.post('/admin/approve-investment', (req, res) => {
  const { adminEmail, userEmail } = req.body;
  if (adminEmail !== ADMIN_EMAIL) {
    return res.json({ success: false, message: 'Unauthorized' });
  }

  const user = findUserByEmail(userEmail);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const investAmount = user.dashboardData.pendingInvestment;
  if (!investAmount || investAmount <= 0) {
    return res.json({ success: false, message: 'No pending investment' });
  }

  if (user.dashboardData.mainWallet < investAmount) {
    return res.json({ success: false, message: `Insufficient Main Wallet balance. Required: $${investAmount.toFixed(2)}, Available: $${user.dashboardData.mainWallet.toFixed(2)}` });
  }

  user.dashboardData.mainWallet -= investAmount;
  user.dashboardData.totalInvestment += investAmount;
  user.dashboardData.totalTransactions += 1;

  const schemaId = 'INV-' + Date.now().toString().slice(-6);

  const newInvestment = {
    schemaId,
    plan: user.dashboardData.pendingPlan,
    amount: investAmount,
    startDate: new Date().toISOString(),
    status: 'active',
    withdrawnProfit: 0
  };

  user.dashboardData.investments.push(newInvestment);

  user.dashboardData.pendingInvestment = 0;
  user.dashboardData.pendingPlan = '';

  addNotification(user, 'Investment Approved', `Your $${investAmount.toFixed(2)} investment in ${newInvestment.plan} plan has been approved and is now active!`, 'success');

  saveUsers();

  console.log(`Admin approved $${investAmount.toFixed(2)} investment (${schemaId}) for ${userEmail}`);
  res.json({ success: true, message: `Investment ${schemaId} approved! Profit will grow daily.` });
});

// Approve deposit
app.post('/admin/approve-deposit', (req, res) => {
  const { adminEmail, userEmail, mainAmount, profitAmount } = req.body;
  if (adminEmail !== ADMIN_EMAIL) {
    return res.json({ success: false, message: 'Unauthorized' });
  }

  const user = findUserByEmail(userEmail);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const main = parseFloat(mainAmount) || 0;
  const profit = parseFloat(profitAmount) || 0;
  const total = main + profit;

  if (total <= 0) {
    return res.json({ success: false, message: 'Enter at least one amount' });
  }

  user.dashboardData.mainWallet += main;
  user.dashboardData.profitWallet += profit;
  user.dashboardData.totalDeposit += total;
  user.dashboardData.totalTransactions += 1;

  const pendingIndex = user.dashboardData.deposits.findIndex(dep => dep.status === 'pending');
  if (pendingIndex !== -1) {
    user.dashboardData.deposits[pendingIndex].mainCredited = main;
    user.dashboardData.deposits[pendingIndex].profitCredited = profit;
    user.dashboardData.deposits[pendingIndex].status = 'approved';
  }

  user.dashboardData.pendingDeposit = 0;
  user.dashboardData.pendingMethod = '';
  user.dashboardData.pendingProof = '';

  addNotification(user, 'Deposit Approved', `Your deposit of $${total.toFixed(2)} has been approved! $${main.toFixed(2)} to Main Wallet, $${profit.toFixed(2)} to Profit Wallet.`, 'success');

  saveUsers();

  console.log(`Admin approved deposit $${total.toFixed(2)} for ${userEmail}`);
  res.json({ success: true, message: `$${total.toFixed(2)} credited! Deposit approved.` });
});

// Approve withdrawal
app.post('/admin/approve-withdraw', (req, res) => {
  const { adminEmail, userEmail, withdrawIndex } = req.body;

  if (adminEmail !== ADMIN_EMAIL) {
    return res.json({ success: false, message: 'Unauthorized' });
  }

  const user = findUserByEmail(userEmail);
  if (!user || !user.dashboardData.withdrawals) {
    return res.json({ success: false, message: 'User or withdrawal not found' });
  }

  const idx = parseInt(withdrawIndex);
  const withdrawal = user.dashboardData.withdrawals[idx];

  if (!withdrawal || withdrawal.status !== 'pending') {
    return res.json({ success: false, message: 'Invalid or already processed withdrawal' });
  }

  withdrawal.status = 'approved';
  withdrawal.approvedAt = new Date().toISOString();

  user.dashboardData.totalWithdraw += withdrawal.amount;

  addNotification(user, 'Withdrawal Approved', `Your withdrawal of $${withdrawal.amount.toFixed(2)} has been approved and processed.`, 'success');

  saveUsers();

  console.log(`Admin approved withdrawal of $${withdrawal.amount.toFixed(2)} for ${userEmail}`);
  res.json({ success: true, message: `Withdrawal of $${withdrawal.amount.toFixed(2)} approved and processed!` });
});

// Update user balances
app.post('/admin/update-balance', (req, res) => {
  const { adminEmail, userEmail, mainWallet, profitWallet } = req.body;

  if (adminEmail !== ADMIN_EMAIL) {
    return res.json({ success: false, message: 'Unauthorized' });
  }

  const user = findUserByEmail(userEmail);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const newMain = parseFloat(mainWallet);
  const newProfit = parseFloat(profitWallet);

  if (isNaN(newMain) || isNaN(newProfit) || newMain < 0 || newProfit < 0) {
    return res.json({ success: false, message: 'Invalid balance values' });
  }

  user.dashboardData.mainWallet = newMain;
  user.dashboardData.profitWallet = newProfit;

  saveUsers();
  console.log(`Admin updated balances for ${userEmail}: Main $${newMain}, Profit $${newProfit}`);
  res.json({ success: true, message: 'Balances updated successfully!' });
});

// Delete user
app.post('/admin/delete-user', (req, res) => {
  const { adminEmail, userEmail } = req.body;

  if (adminEmail !== ADMIN_EMAIL) {
    return res.json({ success: false, message: 'Unauthorized' });
  }

  const userIndex = users.findIndex(u => u.email.toLowerCase() === userEmail.toLowerCase());
  if (userIndex === -1) {
    return res.json({ success: false, message: 'User not found' });
  }

  const deletedUser = users.splice(userIndex, 1)[0];
  saveUsers();

  console.log(`Admin DELETED user: ${deletedUser.username} (${deletedUser.email})`);
  res.json({ success: true, message: `User ${deletedUser.username} permanently deleted.` });
});

// Manual credit
app.post('/admin/manual-credit', (req, res) => {
  const { adminEmail, userEmail, mainAmount, profitAmount } = req.body;

  if (adminEmail !== ADMIN_EMAIL) {
    return res.json({ success: false, message: 'Unauthorized' });
  }

  const user = findUserByEmail(userEmail);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const main = parseFloat(mainAmount) || 0;
  const profit = parseFloat(profitAmount) || 0;
  const total = main + profit;

  if (total <= 0) {
    return res.json({ success: false, message: 'No amount provided' });
  }

  user.dashboardData.mainWallet += main;
  user.dashboardData.profitWallet += profit;

  saveUsers();

  console.log(`Admin manually credited $${main.toFixed(2)} (Main) + $${profit.toFixed(2)} (Profit) to ${userEmail}`);
  res.json({ success: true, message: `$${total.toFixed(2)} manually credited to wallets!` });
});

// Send Money
app.post('/send-money', (req, res) => {
  const { senderEmail, recipientIdentifier, fromWallet, amount, note = '' } = req.body;

  const sender = findUserByEmail(senderEmail);
  if (!sender) {
    return res.json({ success: false, message: 'Sender not found' });
  }

  const amt = parseFloat(amount);
  if (isNaN(amt) || amt <= 0) {
    return res.json({ success: false, message: 'Invalid amount' });
  }

  const recipient = users.find(u => 
    u.email.toLowerCase() === recipientIdentifier.toLowerCase() ||
    (u.username && u.username.toLowerCase() === recipientIdentifier.toLowerCase())
  );

  if (!recipient) {
    return res.json({ success: false, message: 'Recipient not found. Check email or username.' });
  }

  if (sender.email.toLowerCase() === recipient.email.toLowerCase()) {
    return res.json({ success: false, message: 'Cannot send money to yourself' });
  }

  const senderBalance = fromWallet === 'main' ? sender.dashboardData.mainWallet : sender.dashboardData.profitWallet;
  if (senderBalance < amt) {
    return res.json({ success: false, message: 'Insufficient balance in selected wallet' });
  }

  if (fromWallet === 'main') {
    sender.dashboardData.mainWallet -= amt;
  } else {
    sender.dashboardData.profitWallet -= amt;
  }

  recipient.dashboardData.mainWallet += amt;

  sender.dashboardData.totalTransactions += 1;
  recipient.dashboardData.totalTransactions += 1;

  const transferLog = {
    date: new Date().toISOString(),
    recipient: recipient.username || recipient.email,
    recipientEmail: recipient.email,
    amount: amt,
    fromWallet: fromWallet,
    note: note,
    status: 'completed'
  };

  if (!sender.dashboardData.transfers) sender.dashboardData.transfers = [];
  sender.dashboardData.transfers.push(transferLog);

  saveUsers();

  console.log(`Transfer: $${amt.toFixed(2)} from ${sender.email} (${fromWallet} wallet) → ${recipient.email}`);

  res.json({ 
    success: true, 
    message: `$${amt.toFixed(2)} successfully sent to ${recipient.username || recipient.email}!` 
  });
});

// Verify Password
app.post('/verify-password', async (req, res) => {
  const { email, password } = req.body;
  const user = findUserByEmail(email);

  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const isMatch = await bcrypt.compare(password, user.password);
  res.json({ success: isMatch });
});

// Request Withdrawal
app.post('/request-withdraw', (req, res) => {
  const { email, fromWallet, amount, method, cryptoType, walletAddress, bankType, accountName, accountNumber, paypalEmail } = req.body;

  const user = findUserByEmail(email);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const amt = parseFloat(amount);
  if (isNaN(amt) || amt <= 0) {
    return res.json({ success: false, message: 'Invalid amount' });
  }

  const balance = fromWallet === 'main' ? user.dashboardData.mainWallet : user.dashboardData.profitWallet;
  if (balance < amt) {
    return res.json({ success: false, message: 'Insufficient balance' });
  }

  if (fromWallet === 'main') {
    user.dashboardData.mainWallet -= amt;
  } else {
    user.dashboardData.profitWallet -= amt;
  }

  const withdrawal = {
    amount: amt,
    fromWallet,
    method,
    date: new Date().toISOString(),
    status: 'pending',
    details: {}
  };

  if (method === 'crypto') {
    withdrawal.details.cryptoType = cryptoType;
    withdrawal.details.walletAddress = walletAddress;
  } else if (method === 'bank') {
    withdrawal.details.bankType = bankType;
    withdrawal.details.accountName = accountName;
    withdrawal.details.accountNumber = accountNumber;
  } else if (method === 'paypal') {
    withdrawal.details.paypalEmail = paypalEmail;
    withdrawal.details.accountName = accountName;
  }

  if (!user.dashboardData.withdrawals) user.dashboardData.withdrawals = [];
  user.dashboardData.withdrawals.push(withdrawal);

  addNotification(user, 'Withdrawal Requested', `Your withdrawal request of $${amt.toFixed(2)} is pending admin approval.`, 'info');

  saveUsers();

  console.log(`Withdrawal request: $${amt} via ${method} from ${email}`);

  res.json({ success: true, message: 'Withdrawal request submitted successfully! Waiting for admin approval.' });
});

// Forgot Password
app.post('/forgot', async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.json({ success: false, message: 'Email is required' });
  }

  const user = findUserByEmail(email);
  if (!user) {
    return res.json({ success: true, message: 'If the email exists, a reset link has been sent.' });
  }

  const resetToken = Math.random().toString(36).substring(2, 15) + Date.now();
  user.resetToken = resetToken;
  user.resetTime = Date.now();
  saveUsers();

  const resetLink = `${BASE_URL}/reset.html?token=${resetToken}`;

  await sendEmail(
    email,
    'Password Reset Request – Investra',
    `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:20px;background: transparent;border: 2px solid #a855f7;border-radius:10px;text-align:center;">
        <h2 style="color:#a855f7;">Password Reset Request</h2>
        <p>Click below to reset your password:</p>
        <p style="margin:30px 0;">
            <a href="${resetLink}" style="background: linear-gradient(to right, #7c3aed, #a855f7);color:white;padding:15px 30px;text-decoration:none;border-radius:50px;font-weight:bold;">Reset Password</a>
        </p>
        <p>This link expires in 1 hour.</p>
        <p>If you didn't request this, please ignore this email.</p>
        <p>Reply to this email if you have questions.</p>
    </div>`,
    `Reset your password: ${resetLink}\n\nExpires in 1 hour.\n\nReply if you have questions.`
  );

  res.json({ success: true, message: 'If the email exists, a reset link has been sent.' });
});

// Reset Password
app.post('/reset', async (req, res) => {
  const { token, newPassword } = req.body;

  const user = users.find(u => u.resetToken === token && Date.now() - u.resetTime < 3600000);
  if (!user) {
    return res.json({ success: false, message: 'Invalid or expired token' });
  }

  user.password = await bcrypt.hash(newPassword, 10);
  delete user.resetToken;
  delete user.resetTime;
  saveUsers();

  await sendEmail(
    user.email,
    'Your Password Has Been Changed',
    `<p>Your Investra password has been successfully changed.</p>
     <p>If this wasn't you, reply to this email or contact support immediately.</p>`
  );

  console.log(`Password reset successful for: ${user.email}`);
  res.json({ success: true, message: 'Password reset successful' });
});

// Admin: Get all users
app.post('/admin/users', (req, res) => {
  const { adminEmail } = req.body;
  if (adminEmail !== ADMIN_EMAIL) {
    return res.json({ success: false, message: 'Unauthorized' });
  }

  const userList = users.map(u => ({
    email: u.email,
    username: u.username || u.email.split('@')[0],
    mainWallet: parseFloat(u.dashboardData.mainWallet).toFixed(2),
    profitWallet: parseFloat(u.dashboardData.profitWallet).toFixed(2),
    totalDeposit: parseFloat(u.dashboardData.totalDeposit || 0).toFixed(2),
    totalInvestment: parseFloat(u.dashboardData.totalInvestment || 0).toFixed(2),
    pendingInvestment: parseFloat(u.dashboardData.pendingInvestment).toFixed(2),
    pendingPlan: u.dashboardData.pendingPlan || 'None',
    pendingDeposit: parseFloat(u.dashboardData.pendingDeposit).toFixed(2),
    pendingMethod: u.dashboardData.pendingMethod || 'None',
    pendingProof: u.dashboardData.pendingProof ? `${BASE_URL}/uploads/${u.dashboardData.pendingProof}` : 'No proof',
    referralCode: u.dashboardData.referralCode,
    registeredAt: u.registeredAt || 'Unknown'
  }));

  res.json({ success: true, users: userList });
});

// Profile & Account Changes
app.post('/change-username', async (req, res) => {
  const { currentEmail, newUsername } = req.body;

  if (!currentEmail || !newUsername) {
    return res.json({ success: false, message: 'Missing required fields' });
  }

  const user = findUserByEmail(currentEmail);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  if (newUsername.trim().length < 3) {
    return res.json({ success: false, message: 'Username must be at least 3 characters' });
  }

  user.username = newUsername.trim();
  saveUsers();
  console.log(`Username changed for ${currentEmail} → ${newUsername}`);
  res.json({ success: true, message: 'Username updated successfully!', username: newUsername });
});

app.post('/change-email', async (req, res) => {
  const { currentEmail, newEmail } = req.body;

  if (!currentEmail || !newEmail) {
    return res.json({ success: false, message: 'Both emails are required' });
  }

  if (!/^\S+@\S+\.\S+$/.test(newEmail)) {
    return res.json({ success: false, message: 'Invalid email format' });
  }

  const user = findUserByEmail(currentEmail);
  if (!user) {
    return res.json({ success: false, message: 'Current user not found' });
  }

  if (findUserByEmail(newEmail)) {
    return res.json({ success: false, message: 'New email already registered' });
  }

  user.email = newEmail.toLowerCase();
  saveUsers();
  console.log(`Email changed: ${currentEmail} → ${newEmail}`);
  res.json({ success: true, message: 'Email updated successfully!' });
});

app.post('/update-profile', async (req, res) => {
  const { email, fullName, phone } = req.body;

  const user = findUserByEmail(email);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  if (fullName !== undefined) user.fullName = fullName.trim();
  if (phone !== undefined) user.phone = phone.trim();

  saveUsers();
  console.log(`Profile updated for ${email}`);
  res.json({ success: true, message: 'Profile updated successfully!' });
});

app.post('/change-password', async (req, res) => {
  const { email, currentPassword, newPassword, confirmPassword } = req.body;

  if (!email || !currentPassword || !newPassword || !confirmPassword) {
    return res.json({ success: false, message: 'All fields are required' });
  }

  if (newPassword !== confirmPassword) {
    return res.json({ success: false, message: 'New passwords do not match' });
  }

  if (newPassword.length < 6) {
    return res.json({ success: false, message: 'New password must be at least 6 characters' });
  }

  const user = findUserByEmail(email);
  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const isMatch = await bcrypt.compare(currentPassword, user.password);
  if (!isMatch) {
    return res.json({ success: false, message: 'Current password is incorrect' });
  }

  user.password = await bcrypt.hash(newPassword, 10);
  saveUsers();
  console.log(`Password changed successfully for ${email}`);
  res.json({ success: true, message: 'Password changed successfully!' });
});

// Transactions endpoint
app.post('/transactions', (req, res) => {
  const { email } = req.body;
  const user = findUserByEmail(email);

  if (!user) {
    return res.json({ success: false });
  }

  const transactions = [];

  if (Array.isArray(user.dashboardData.deposits)) {
    user.dashboardData.deposits.forEach(dep => {
      transactions.push({
        date: dep.date,
        type: 'deposit',
        description: `Deposit via ${dep.method}${dep.profitCredited > 0 ? ' (Bonus included)' : ''}`,
        amount: dep.amount,
        wallet: dep.profitCredited > 0 ? 'Main + Profit' : 'Main',
        status: dep.status || 'completed'
      });
    });
  }

  if (Array.isArray(user.dashboardData.investments)) {
    user.dashboardData.investments.forEach(inv => {
      transactions.push({
        date: inv.startDate,
        type: 'investment',
        description: `Invested in ${inv.plan} Plan (${inv.schemaId})`,
        amount: inv.amount,
        wallet: 'Main → Profit',
        status: 'completed'
      });
    });
  }

  transactions.sort((a, b) => new Date(b.date) - new Date(a.date));

  res.json({
    success: true,
    transactions
  });
});

// KYC endpoints
app.post('/submit-kyc', upload.fields([
  { name: 'frontUpload', maxCount: 1 },
  { name: 'backUpload', maxCount: 1 },
  { name: 'passportUpload', maxCount: 1 }
]), async (req, res) => {
  const { email, docType, docNumber, fullName, dob, expiry } = req.body;

  const user = findUserByEmail(email);
  if (!user) return res.json({ success: false, message: 'User not found' });

  const documents = [];
  if (req.files['frontUpload']) documents.push(req.files['frontUpload'][0].filename);
  if (req.files['backUpload']) documents.push(req.files['backUpload'][0].filename);
  if (req.files['passportUpload']) documents.push(req.files['passportUpload'][0].filename);

  if (documents.length === 0) {
    return res.json({ success: false, message: 'At least one document image is required' });
  }

  user.dashboardData.kyc = {
    status: 'pending',
    details: { docType, docNumber, fullName, dob, expiry: expiry || null },
    documents
  };

  addNotification(user, 'KYC Submitted', 'Your KYC documents have been submitted and are under review.', 'info');

  saveUsers();

  console.log(`KYC submitted by ${email} - ${docType}`);

  try {
    await sendEmail(
      ADMIN_EMAIL,
      'New KYC Submission',
      `
        <h3>New KYC Submission</h3>
        <p><strong>User:</strong> ${user.username} (${email})</p>
        <p><strong>Document Type:</strong> ${docType}</p>
        <p>Review in the admin dashboard.</p>
      `
    );
  } catch (e) {
    console.error('Failed to send KYC notification');
  }

  res.json({ success: true, message: 'KYC submitted successfully!' });
});

app.post('/admin/approve-kyc', (req, res) => {
  const { adminEmail, userEmail } = req.body;
  if (adminEmail !== ADMIN_EMAIL) return res.json({ success: false, message: 'Unauthorized' });

  const user = findUserByEmail(userEmail);
  if (!user || !user.dashboardData.kyc || user.dashboardData.kyc.status !== 'pending') {
    return res.json({ success: false, message: 'No pending KYC found' });
  }

  user.dashboardData.kyc.status = 'approved';
  addNotification(user, 'KYC Approved!', 'Congratulations! Your identity has been successfully verified.', 'success');
  saveUsers();

  console.log(`Admin approved KYC for ${userEmail}`);
  res.json({ success: true, message: 'KYC approved successfully' });
});

app.post('/admin/reject-kyc', (req, res) => {
  const { adminEmail, userEmail } = req.body;
  if (adminEmail !== ADMIN_EMAIL) return res.json({ success: false, message: 'Unauthorized' });

  const user = findUserByEmail(userEmail);
  if (!user || !user.dashboardData.kyc || user.dashboardData.kyc.status !== 'pending') {
    return res.json({ success: false, message: 'No pending KYC found' });
  }

  user.dashboardData.kyc.status = 'rejected';
  addNotification(user, 'KYC Rejected', 'Your KYC submission was rejected. Please check your documents and resubmit.', 'warning');
  saveUsers();

  console.log(`Admin rejected KYC for ${userEmail}`);
  res.json({ success: true, message: 'KYC rejected' });
});

// Request Deposit
app.post('/request-deposit', upload.single('paymentProof'), async (req, res) => {
  const { paymentMethod, amountUsd, registeredEmail } = req.body;

  const user = findUserByEmail(registeredEmail);
  if (!user) {
    return res.json({ success: false, message: 'User not found. Please check your email.' });
  }

  const amount = parseFloat(amountUsd);
  if (isNaN(amount) || amount <= 0) {
    return res.json({ success: false, message: 'Invalid amount' });
  }

  user.dashboardData.deposits.push({
    amount: amount,
    mainCredited: 0,
    profitCredited: 0,
    method: paymentMethod,
    date: new Date().toISOString(),
    status: 'pending',
    proof: req.file ? req.file.filename : null
  });

  user.dashboardData.pendingDeposit = amount;
  user.dashboardData.pendingMethod = paymentMethod;
  user.dashboardData.pendingProof = req.file ? req.file.filename : '';

  addNotification(user, 'Deposit Request Submitted', `Your deposit of $${amount.toFixed(2)} via ${paymentMethod} has been submitted and is awaiting admin approval.`, 'info');

  saveUsers();

  console.log(`Deposit request: $${amount} via ${paymentMethod} from ${registeredEmail}`);

  try {
    const proofUrl = req.file ? `${BASE_URL}/uploads/${req.file.filename}` : 'No proof uploaded';
    await sendEmail(
      ADMIN_EMAIL,
      'New Deposit Request',
      `
        <h3>New Deposit Request</h3>
        <p><strong>User:</strong> ${user.username} (${registeredEmail})</p>
        <p><strong>Method:</strong> ${paymentMethod}</p>
        <p><strong>Amount:</strong> $${amount.toFixed(2)}</p>
        <p><strong>Proof:</strong> <a href="${proofUrl}" target="_blank">View Payment Proof</a></p>
        <p>Approve in the admin dashboard.</p>
        <p>Reply to this email if you have questions.</p>
      `
    );
  } catch (e) {
    console.error('Failed to send deposit notification');
  }

  res.json({ success: true, message: 'Deposit request submitted! Waiting for approval.' });
});

// Request Investment
app.post('/request-investment', async (req, res) => {
  const { email, amount, planName } = req.body;
  const user = findUserByEmail(email);

  if (!user) {
    return res.json({ success: false, message: 'User not found' });
  }

  const investAmount = parseFloat(amount);
  if (isNaN(investAmount) || investAmount <= 0) {
    return res.json({ success: false, message: 'Invalid amount' });
  }

  user.dashboardData.pendingInvestment = investAmount;
  user.dashboardData.pendingPlan = planName;

  addNotification(user, 'Investment Request Submitted', `Your investment of $${investAmount.toFixed(2)} in ${planName} plan is pending approval.`, 'info');

  saveUsers();

  console.log(`${email} requested $${investAmount} investment in ${planName}`);

  try {
    await sendEmail(
      ADMIN_EMAIL,
      'New Investment Request!',
      `
        <h3>New Investment Request</h3>
        <p><strong>User:</strong> ${user.username} (${email})</p>
        <p><strong>Plan:</strong> ${planName}</p>
        <p><strong>Amount:</strong> $${investAmount.toFixed(2)}</p>
        <p>Approve in the admin dashboard.</p>
        <p>Reply if you have questions.</p>
      `
    );
  } catch (e) {
    console.error('Failed to send investment request email');
  }

  res.json({ success: true, message: 'Investment request submitted! Waiting for admin approval.' });
});

// Quick test route for email
app.get('/test-email', async (req, res) => {
  try {
    await sendEmail(
      'your-test-email@gmail.com', // ← change to your email for testing
      'Simple Test Message from Investra',
      '<p>Hello! This is a plain test from team@mail.investra.it.com.</p><p>Reply if you received it.</p>',
      'Hello! Simple test message. Reply if received.'
    );
    res.send('Plain test email sent! Check inbox/spam.');
  } catch (err) {
    console.error('Plain test failed:', err.message);
    res.status(500).send('Error – check terminal.');
  }
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Backend running on http://localhost:${PORT}`);
  console.log('EMAIL SYSTEM ACTIVE!');
  console.log(`Sending from: ${FROM_EMAIL}`);
  console.log(`BASE_URL (for links): ${BASE_URL}`);
});