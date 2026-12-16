import express from 'express';
import cors from 'cors';
import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const app = express();
// Configure CORS for production GitHub Pages and local testing
app.use(cors()); // Allow all origins for Render frontend and GitHub Pages
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Lightweight Health & Readiness Endpoints for Render instance monitoring, cold-start handling & pre-warming
const healthHandler = (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const dbReady = mongoose.connection.readyState === 1;
    res.status(200).json({
        status: dbReady ? 'healthy' : 'warming_up',
        service: 'asha-wellness-backend',
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        dbReady
    });
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

const readinessHandler = (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const dbReady = mongoose.connection.readyState === 1;
    res.status(dbReady ? 200 : 503).json({
        ready: dbReady,
        status: dbReady ? 'ready' : 'connecting'
    });
};

app.get('/readiness', readinessHandler);
app.get('/api/readiness', readinessHandler);

// Persistent Storage Setup (MongoDB) with connection pooling, fail-fast timeouts & auto-reconnect
const MONGODB_URI = process.env.MONGODB_URI;
const mongooseOptions = {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 10000,
    socketTimeoutMS: 45000,
    maxPoolSize: 10,
    minPoolSize: 2
};

let isConnecting = false;
async function ensureDbConnected() {
    if (mongoose.connection.readyState === 1 || !MONGODB_URI) return;
    if (isConnecting) return;
    isConnecting = true;
    try {
        await mongoose.connect(MONGODB_URI, mongooseOptions);
        console.log('Connected to MongoDB cluster securely with connection pooling.');
    } catch (err) {
        console.error('MongoDB connection error:', err.message);
    } finally {
        isConnecting = false;
    }
}

mongoose.connection.on('disconnected', () => {
    console.warn('MongoDB disconnected. Triggering automatic reconnection...');
    ensureDbConnected().catch(() => {});
});

mongoose.connection.on('error', (err) => {
    console.error('MongoDB connection error event:', err.message);
});

if (MONGODB_URI) {
    ensureDbConnected().catch(() => {});
} else {
    console.warn('WARNING: MONGODB_URI is not set. The backend will crash on booking attempts unless configured.');
}

// Reconnect middleware for incoming requests if database connection dropped
app.use((req, res, next) => {
    if (MONGODB_URI && mongoose.connection.readyState === 0) {
        ensureDbConnected().catch(() => {});
    }
    next();
});

const BookingSchema = new mongoose.Schema({
    name: String,
    email: String,
    phone: { type: String, default: '' },
    date: String,
    slot: String,
    sessionFormat: String,
    service: String,
    duration: String,
    durationMinutes: { type: Number, default: 60 },
    fee: Number,
    feeFormatted: String,
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    paymentStatus: { 
        type: String, 
        enum: ['pending_payment', 'pending_verification', 'paid', 'rejected'], 
        default: 'pending_payment' 
    },
    utr: { type: String, default: '' },
    paymentScreenshot: { type: String, default: '' },
    paymentSubmittedAt: Date,
    approvalToken: String,
    tokenExpiry: Date,
    calendarEventId: String,
    meetingUrl: String,
    confirmationEmailSent: { type: Boolean, default: false },
    therapistConfirmationEmailSent: { type: Boolean, default: false },
    calendarEventCreated: { type: Boolean, default: false },
    confirmationError: String,
    therapistConfirmationError: String,
    adminBookingNotificationSent: { type: Boolean, default: false },
    adminBookingNotificationError: String,
    adminPaymentNotificationSent: { type: Boolean, default: false },
    adminPaymentNotificationError: String,
    feedbackToken: { type: String, default: null },
    sessionStartTime: { type: Date, default: null },
    sessionEndTime: { type: Date, default: null },
    feedbackSubmitted: { type: Boolean, default: false },
    feedbackSubmittedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
    actionTimestamp: Date
});
BookingSchema.index({ date: 1, slot: 1 }, { 
    unique: true, 
    partialFilterExpression: { status: { $in: ['pending', 'approved'] } } 
});
BookingSchema.index({ status: 1, createdAt: -1 });
const Booking = mongoose.model('Booking', BookingSchema);

// Authoritative Services & Fee Catalog with exact service-based appointment durations
const SERVICES_MAP = {
    'Individual Therapy / Counselling': {
        name: 'Individual Therapy / Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 3300,
        feeFormatted: '₹3,300'
    },
    'Family Therapy / Counselling': {
        name: 'Family Therapy / Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 4499,
        feeFormatted: '₹4,499'
    },
    'Marital Therapy / Counselling': {
        name: 'Marital Therapy / Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 4499,
        feeFormatted: '₹4,499'
    },
    'Pre-Marital Counselling': {
        name: 'Pre-Marital Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 2400,
        feeFormatted: '₹2,400'
    },
    'Student Counselling / Therapy — 45–60 min (₹599)': {
        name: 'Student Counselling / Therapy',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 599,
        feeFormatted: '₹599'
    },
    'Student Counselling / Therapy — 30 min (₹299)': {
        name: 'Student Counselling / Therapy',
        duration: '30 min',
        durationMinutes: 30,
        fee: 299,
        feeFormatted: '₹299'
    },
    'Consultation': {
        name: 'Consultation',
        duration: '15–20 min',
        durationMinutes: 20,
        fee: 600,
        feeFormatted: '₹600'
    },
    'individual-therapy': {
        name: 'Individual Therapy / Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 3300,
        feeFormatted: '₹3,300'
    },
    'family-therapy': {
        name: 'Family Therapy / Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 4499,
        feeFormatted: '₹4,499'
    },
    'marital-therapy': {
        name: 'Marital Therapy / Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 4499,
        feeFormatted: '₹4,499'
    },
    'pre-marital': {
        name: 'Pre-Marital Counselling',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 2400,
        feeFormatted: '₹2,400'
    },
    'student-therapy-60': {
        name: 'Student Counselling / Therapy',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 599,
        feeFormatted: '₹599'
    },
    'student-therapy-30': {
        name: 'Student Counselling / Therapy',
        duration: '30 min',
        durationMinutes: 30,
        fee: 299,
        feeFormatted: '₹299'
    },
    'consultation': {
        name: 'Consultation',
        duration: '15–20 min',
        durationMinutes: 20,
        fee: 600,
        feeFormatted: '₹600'
    },
    'Student Counselling / Therapy (45–60 min)': {
        name: 'Student Counselling / Therapy',
        duration: '45–60 min',
        durationMinutes: 60,
        fee: 599,
        feeFormatted: '₹599'
    },
    'Student Counselling / Therapy (30 min)': {
        name: 'Student Counselling / Therapy',
        duration: '30 min',
        durationMinutes: 30,
        fee: 299,
        feeFormatted: '₹299'
    }
};

function getBackendServiceData(raw) {
    if (!raw) return null;
    if (SERVICES_MAP[raw]) return SERVICES_MAP[raw];
    const rawLower = String(raw).trim().toLowerCase();
    for (const key in SERVICES_MAP) {
        if (key.toLowerCase() === rawLower) {
            return SERVICES_MAP[key];
        }
    }
    if (rawLower.includes('student') && rawLower.includes('30')) {
        return SERVICES_MAP['student-therapy-30'];
    }
    if (rawLower.includes('student')) {
        return SERVICES_MAP['student-therapy-60'];
    }
    if (rawLower.includes('consultation')) {
        return SERVICES_MAP['consultation'];
    }
    for (const key in SERVICES_MAP) {
        if (SERVICES_MAP[key].name && SERVICES_MAP[key].name.toLowerCase() === rawLower) {
            return SERVICES_MAP[key];
        }
    }
    return null;
}

function getServiceDurationMinutes(serviceNameOrKey, durationStr) {
    const s = getBackendServiceData(serviceNameOrKey);
    if (s && s.durationMinutes) return s.durationMinutes;
    if (durationStr) {
        const dLower = String(durationStr).toLowerCase();
        if (dLower.includes('30')) return 30;
        if (dLower.includes('15') || dLower.includes('20')) return 20;
        if (dLower.includes('45') || dLower.includes('60')) return 60;
    }
    if (s && s.duration) {
        const dLower = s.duration.toLowerCase();
        if (dLower.includes('30')) return 30;
        if (dLower.includes('15') || dLower.includes('20')) return 20;
        if (dLower.includes('45') || dLower.includes('60')) return 60;
    }
    return 60;
}

function parseSlotToTime(dateStr, slotStr) {
    if (!slotStr && dateStr && typeof dateStr === 'string') {
        slotStr = dateStr;
        dateStr = '2026-01-01';
    }
    if (!dateStr || !slotStr) return null;
    const dateParts = dateStr.split('-');
    if (dateParts.length !== 3) return null;
    const [yyyy, mm, dd] = dateParts.map(Number);
    const match = String(slotStr).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (!match) return null;
    let hour = parseInt(match[1], 10);
    const minute = parseInt(match[2], 10);
    const ampm = match[3].toUpperCase();
    if (ampm === 'PM' && hour !== 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;

    // Treat as IST (Asia/Kolkata is UTC+5:30)
    const startIST = new Date(Date.UTC(yyyy, mm - 1, dd, hour - 5, minute - 30, 0, 0));
    const minutesFromMidnight = hour * 60 + minute;
    return {
        startIST,
        hour24: hour,
        minute: minute,
        minutesFromMidnight: minutesFromMidnight,
        valueOf() { return minutesFromMidnight; }
    };
}

function doIntervalsOverlap(startA, endA, startB, endB) {
    return Math.max(startA, startB) < Math.min(endA, endB);
}

function getApprovedSchedulingWindow(dateInput) {
    let isSunday = false;
    if (typeof dateInput === 'number') {
        isSunday = (dateInput === 0);
    } else if (dateInput instanceof Date) {
        isSunday = (dateInput.getDay() === 0);
    } else if (typeof dateInput === 'string') {
        const parts = dateInput.split('-').map(Number);
        if (parts.length === 3) {
            const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
            isSunday = d.getUTCDay() === 0;
        }
    }

    if (isSunday) {
        // Sunday: 12:00 PM to 4:00 PM
        return {
            isSunday: true,
            windowStartMinutes: 12 * 60, // 720 (12:00 PM)
            windowEndMinutes: 16 * 60,   // 960 (4:00 PM)
            startMin: 12 * 60,
            endMin: 16 * 60,
            hourlySlots: ['12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM'],
            subSlots: ['12:00 PM', '12:30 PM', '1:00 PM', '1:30 PM', '2:00 PM', '2:30 PM', '3:00 PM', '3:30 PM']
        };
    } else {
        // Monday - Saturday: 5:00 PM to 9:00 PM
        return {
            isSunday: false,
            windowStartMinutes: 17 * 60, // 1020 (5:00 PM)
            windowEndMinutes: 21 * 60,   // 1260 (9:00 PM)
            startMin: 17 * 60,
            endMin: 21 * 60,
            hourlySlots: ['5:00 PM', '6:00 PM', '7:00 PM', '8:00 PM'],
            subSlots: ['5:00 PM', '5:30 PM', '6:00 PM', '6:30 PM', '7:00 PM', '7:30 PM', '8:00 PM', '8:30 PM']
        };
    }
}

function isValidSlotForService(dateStr, slotStr, durationMinutes) {
    const parsed = parseSlotToTime(dateStr, slotStr);
    if (!parsed) return false;
    const windowInfo = getApprovedSchedulingWindow(dateStr);
    const slotStart = parsed.minutesFromMidnight;
    const slotEnd = slotStart + durationMinutes;

    if (slotStart < windowInfo.windowStartMinutes || slotEnd > windowInfo.windowEndMinutes) {
        return false;
    }

    if (durationMinutes === 60) {
        return windowInfo.hourlySlots.includes(slotStr);
    } else {
        return windowInfo.subSlots.includes(slotStr);
    }
}

// --- Contact / Inquiry System ---
const InquirySchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true },
    supportType: { type: String, default: '' },
    mode: { type: String, default: 'online' },
    message: { type: String, required: true },
    emailSent: { type: Boolean, default: false },
    emailError: { type: String, default: null },
    providerUsed: { type: String, default: null },
    recipients: [{ type: String }],
    createdAt: { type: Date, default: Date.now }
});
InquirySchema.index({ email: 1, createdAt: -1 });
const Inquiry = mongoose.model('Inquiry', InquirySchema);

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

const DEFAULT_ADMIN_EMAILS = 'asha.suhasinim@gmail.com,ymvshiva1784@gmail.com';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeAndValidateEmailList(rawInput) {
    if (!rawInput) return [];
    const items = String(rawInput).split(/[,;]+/);
    const validEmails = [];
    for (let item of items) {
        if (!item) continue;
        const trimmed = item.trim();
        // Specifically filter out known broken, malformed, or obsolete addresses (e.g. over-quota jyothsnabalu.85@gmail.com or variants with spaces)
        const normalized = trimmed.toLowerCase().replace(/\s+/g, '');
        if (normalized.includes('jyothsnabalu.85@gmail.com') || (normalized.includes('jyoths') && normalized.includes('nabalu'))) {
            console.warn(`[RECIPIENT FILTER] Excluding obsolete/over-quota recipient address: "${trimmed}"`);
            continue;
        }
        if (EMAIL_REGEX.test(trimmed)) {
            if (!validEmails.includes(trimmed)) {
                validEmails.push(trimmed);
            }
        } else {
            console.warn(`[RECIPIENT FILTER] Excluding malformed email address: "${trimmed}"`);
        }
    }
    return validEmails;
}

function getAdminEmailRecipients({ purpose = 'general' } = {}) {
    let rawRecipients = '';
    if (purpose === 'review') {
        rawRecipients = process.env.REVIEW_NOTIFICATION_EMAIL || process.env.REVIEW_NOTIFICATION_EMAILS || '';
    } else if (purpose === 'booking') {
        rawRecipients = process.env.BOOKING_NOTIFICATION_EMAIL || process.env.BOOKING_NOTIFICATION_EMAILS || '';
    }

    if (!rawRecipients) {
        rawRecipients = process.env.ADMIN_EMAIL || process.env.ADMIN_EMAILS || process.env.CONTACT_RECIPIENT_EMAILS || '';
    }

    let recipientList = sanitizeAndValidateEmailList(rawRecipients);

    if (recipientList.length === 0) {
        recipientList = sanitizeAndValidateEmailList(DEFAULT_ADMIN_EMAILS);
    }

    return {
        recipientList,
        recipientsCsv: recipientList.join(',')
    };
}

function checkAndLogMailboxQuotaWarning(errorMsg) {
    if (!errorMsg) return;
    const str = String(errorMsg).toLowerCase();
    if (str.includes('quota') || str.includes('inbox full') || str.includes('mailbox full') || str.includes('552') || str.includes('452') || str.includes('over quota') || str.includes('storage')) {
        console.warn(`[OPERATIONAL WARNING - MAILBOX OVER QUOTA] A recipient mailbox reported a storage quota or capacity failure: "${errorMsg}". Note: External Google mailbox storage quotas cannot be expanded through application code. The recipient mailbox owner must free up storage or upgrade Google One storage to receive messages.`);
    }
}

async function sendAdminBookingNotification({ subject, htmlBody, replyTo }) {
    const { recipientsCsv, recipientList } = getAdminEmailRecipients({ purpose: 'booking' });
    const relayUrl = process.env.GOOGLE_REVIEW_RELAY_URL;
    const relaySecret = process.env.GOOGLE_RELAY_SECRET;

    let emailDelivered = false;
    let deliveryError = null;
    let providerUsed = null;

    // 1. Primary provider: Google Apps Script Relay
    if (relayUrl && relaySecret) {
        try {
            let relayResponse = await fetch(relayUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(12000),
                body: JSON.stringify({
                    secret: relaySecret,
                    to: recipientsCsv,
                    replyTo: replyTo || undefined,
                    subject: subject,
                    htmlBody: htmlBody
                }),
                redirect: 'manual'
            });

            if (relayResponse.status === 302 || relayResponse.status === 303) {
                const location = relayResponse.headers.get('location');
                if (location) {
                    relayResponse = await fetch(location, { method: 'GET' });
                }
            }

            if (relayResponse.ok) {
                const relayData = await relayResponse.json().catch(() => ({}));
                if (relayData.success && relayData.emailSent !== false) {
                    emailDelivered = true;
                    providerUsed = 'gas-relay';
                    deliveryError = null;
                } else {
                    deliveryError = relayData.error || relayData.emailError || 'Relay reported email failure';
                }
            } else {
                deliveryError = `Google Relay HTTP ${relayResponse.status}`;
            }
        } catch (gasErr) {
            deliveryError = `Google Relay network error: ${gasErr.message}`;
        }
    } else {
        deliveryError = 'Google Relay URL or Secret is not configured in environment.';
    }

    // 2. Secondary fallback: Resend
    if (!emailDelivered && process.env.RESEND_API_KEY) {
        try {
            const resend = new Resend(process.env.RESEND_API_KEY);
            const resendResult = await resend.emails.send({
                from: process.env.RESEND_FROM || 'inquiries@ashasuhasini.com',
                to: recipientList,
                replyTo: replyTo || undefined,
                subject: subject,
                html: htmlBody
            });
            if (resendResult && !resendResult.error) {
                emailDelivered = true;
                providerUsed = 'resend';
                deliveryError = null;
            } else {
                deliveryError = resendResult.error ? JSON.stringify(resendResult.error) : 'Resend error';
            }
        } catch (resendErr) {
            deliveryError = `Resend exception: ${resendErr.message}`;
        }
    }

    // 3. Tertiary fallback: Nodemailer SMTP
    if (!emailDelivered && process.env.SMTP_USER && process.env.SMTP_PASS) {
        try {
            const transporter = nodemailer.createTransport({
                service: 'gmail',
                auth: {
                    user: process.env.SMTP_USER,
                    pass: process.env.SMTP_PASS
                }
            });
            await transporter.sendMail({
                from: process.env.SMTP_USER,
                to: recipientsCsv,
                replyTo: replyTo || undefined,
                subject: subject,
                html: htmlBody
            });
            emailDelivered = true;
            providerUsed = 'smtp';
            deliveryError = null;
        } catch (smtpErr) {
            deliveryError = `SMTP exception: ${smtpErr.message}`;
        }
    }

    if (!emailDelivered) {
        console.error(`Admin notification email delivery failed (${subject}):`, deliveryError);
    } else {
        console.log(`Admin notification email delivered via ${providerUsed} to ${recipientsCsv}`);
    }

    return { emailDelivered, deliveryError, providerUsed };
}

async function sendInquiryNotification({ name, email, supportType, mode, message }) {
    const { recipientsCsv, recipientList } = getAdminEmailRecipients({ purpose: 'inquiry' });

    const supportLabels = {
        'individual': 'Individual therapy',
        'family': 'Family / marital therapy',
        'student': 'Student / academic concerns',
        'corporate': 'Corporate wellness',
        'other': 'Not sure / other'
    };
    const supportLabel = supportLabels[supportType] || supportType || 'Not specified';
    const modeLabel = mode === 'online' ? 'Online Session' : (mode || 'Online Session');

    const subject = `New Website Inquiry from ${name} - Asha Suhasini Mental Wellness`;
    const htmlBody = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px; background-color: #ffffff;">
            <div style="border-bottom: 2px solid #82a89d; padding-bottom: 16px; margin-bottom: 20px;">
                <h2 style="color: #2c4a3e; margin: 0; font-size: 22px;">New Contact / Inquiry Received</h2>
                <p style="color: #666; margin: 4px 0 0 0; font-size: 14px;">A visitor submitted the contact form on ashasuhasini.com</p>
            </div>
            
            <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                <tr>
                    <td style="padding: 8px 0; color: #555; width: 140px; font-weight: 600;">Full Name:</td>
                    <td style="padding: 8px 0; color: #111;">${escapeHtml(name)}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Email:</td>
                    <td style="padding: 8px 0;"><a href="mailto:${escapeHtml(email)}" style="color: #2c4a3e; text-decoration: underline;">${escapeHtml(email)}</a></td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Support Needed:</td>
                    <td style="padding: 8px 0; color: #111;">${escapeHtml(supportLabel)}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Session Format:</td>
                    <td style="padding: 8px 0; color: #111;">${escapeHtml(modeLabel)}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Submitted At:</td>
                    <td style="padding: 8px 0; color: #111;">${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} (IST)</td>
                </tr>
            </table>
            
            <div style="margin-top: 16px; margin-bottom: 24px;">
                <p style="color: #555; font-weight: 600; margin: 0 0 8px 0;">Message:</p>
                <blockquote style="margin: 0; padding: 16px; background-color: #f7faf9; border-left: 4px solid #82a89d; border-radius: 4px; color: #222; font-size: 15px; line-height: 1.6; white-space: pre-wrap;">${escapeHtml(message)}</blockquote>
            </div>
            
            <div style="border-top: 1px solid #e0e0e0; padding-top: 16px; text-align: center;">
                <a href="mailto:${escapeHtml(email)}?subject=Re: Your Inquiry - Asha Suhasini Mental Wellness" style="display: inline-block; padding: 12px 24px; background-color: #82a89d; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600;">Reply to ${escapeHtml(name)}</a>
            </div>
        </div>
    `;

    let emailDelivered = false;
    let deliveryError = null;
    let providerUsed = null;

    // 1. Primary provider: Google Apps Script Relay
    const relayUrl = process.env.GOOGLE_REVIEW_RELAY_URL;
    const relaySecret = process.env.GOOGLE_RELAY_SECRET;

    if (relayUrl && relaySecret) {
        try {
            let relayResponse = await fetch(relayUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(12000),
                body: JSON.stringify({
                    secret: relaySecret,
                    to: recipientsCsv,
                    subject: subject,
                    htmlBody: htmlBody
                }),
                redirect: 'manual'
            });

            if (relayResponse.status === 302 || relayResponse.status === 303) {
                const location = relayResponse.headers.get('location');
                if (location) {
                    relayResponse = await fetch(location, { method: 'GET' });
                }
            }

            if (relayResponse.ok) {
                const relayData = await relayResponse.json();
                if (relayData.success && relayData.emailSent !== false) {
                    emailDelivered = true;
                    providerUsed = 'gas-relay';
                    deliveryError = null;
                } else {
                    deliveryError = relayData.error || relayData.emailError || 'Relay reported email failure';
                }
            } else {
                deliveryError = `Google Relay HTTP ${relayResponse.status}`;
            }
        } catch (gasErr) {
            deliveryError = `Google Relay network error: ${gasErr.message}`;
        }
    } else {
        deliveryError = 'Google Relay URL or Secret is not configured in environment.';
    }

    // 2. Secondary fallback: Resend (if configured)
    if (!emailDelivered && process.env.RESEND_API_KEY) {
        try {
            const resend = new Resend(process.env.RESEND_API_KEY);
            const resendResult = await resend.emails.send({
                from: process.env.RESEND_FROM || 'inquiries@ashasuhasini.com',
                to: recipientList,
                subject: subject,
                html: htmlBody
            });
            if (resendResult && !resendResult.error) {
                emailDelivered = true;
                providerUsed = 'resend';
                deliveryError = null;
            } else {
                deliveryError = resendResult.error ? JSON.stringify(resendResult.error) : 'Resend error';
            }
        } catch (resendErr) {
            deliveryError = `Resend exception: ${resendErr.message}`;
        }
    }

    // 3. Tertiary fallback: Nodemailer SMTP (if configured)
    if (!emailDelivered && process.env.SMTP_USER && process.env.SMTP_PASS) {
        try {
            const transporter = nodemailer.createTransport({
                service: 'gmail',
                auth: {
                    user: process.env.SMTP_USER,
                    pass: process.env.SMTP_PASS
                }
            });
            await transporter.sendMail({
                from: process.env.SMTP_USER,
                to: recipientsCsv,
                replyTo: email,
                subject: subject,
                html: htmlBody
            });
            emailDelivered = true;
            providerUsed = 'smtp';
            deliveryError = null;
        } catch (smtpErr) {
            deliveryError = `SMTP exception: ${smtpErr.message}`;
        }
    }

    return {
        emailDelivered,
        providerUsed,
        deliveryError,
        recipients: recipientList
    };
}

const handleContactInquiry = async (req, res) => {
    const { name, email, supportType, mode, message } = req.body;

    if (!name || !email || !message) {
        return res.status(400).json({ error: 'Name, email, and message are required.' });
    }

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return res.status(400).json({ error: 'Invalid email address.' });
    }

    if (message.length > 5000) {
        return res.status(400).json({ error: 'Message is too long (maximum 5000 characters).' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const cleanName = name.trim();
    const cleanMessage = message.trim();
    const cleanSupportType = (supportType || '').trim();
    const cleanMode = (mode || 'online').trim();

    try {
        let inquiry = null;
        if (mongoose.connection.readyState === 1) {
            const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
            const existing = await Inquiry.findOne({
                email: normalizedEmail,
                message: cleanMessage,
                createdAt: { $gte: fiveMinutesAgo }
            }).sort({ createdAt: -1 });

            if (existing) {
                if (existing.emailSent) {
                    return res.status(200).json({
                        success: true,
                        emailSent: true,
                        message: 'Thank you for reaching out. Your inquiry has been noted and you will receive a response via email.',
                        duplicate: true
                    });
                }
                inquiry = existing;
            } else {
                inquiry = new Inquiry({
                    name: cleanName,
                    email: normalizedEmail,
                    supportType: cleanSupportType,
                    mode: cleanMode,
                    message: cleanMessage,
                    emailSent: false,
                    recipients: []
                });
                await inquiry.save();
            }
        }

        const sendResult = await sendInquiryNotification({
            name: cleanName,
            email: normalizedEmail,
            supportType: cleanSupportType,
            mode: cleanMode,
            message: cleanMessage
        });

        if (inquiry) {
            inquiry.emailSent = sendResult.emailDelivered;
            inquiry.emailError = sendResult.deliveryError;
            inquiry.providerUsed = sendResult.providerUsed;
            inquiry.recipients = sendResult.recipients;
            await inquiry.save();
        }

        if (sendResult.emailDelivered) {
            return res.status(200).json({
                success: true,
                emailSent: true,
                provider: sendResult.providerUsed,
                message: 'Thank you for reaching out. Your inquiry has been noted and you will receive a response via email.'
            });
        } else {
            console.error('Contact inquiry email notification failed:', sendResult.deliveryError);
            return res.status(200).json({
                success: false,
                saved: !!inquiry,
                emailSent: false,
                error: 'Email delivery could not be completed at this time.',
                message: 'Your inquiry has been received, but the email notification could not be delivered at this moment.'
            });
        }
    } catch (err) {
        console.error('Error handling contact inquiry:', err);
        return res.status(500).json({
            success: false,
            error: 'Failed to process inquiry. Please try again later.'
        });
    }
};

app.post('/api/contact', handleContactInquiry);
app.post('/api/inquiry', handleContactInquiry);

// --- Review System ---
const ReviewSchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    message: { type: String, required: true },
    country: { type: String },
    state: { type: String },
    city: { type: String },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    approvalToken: { type: String },
    tokenExpiry: { type: Date },
    createdAt: { type: Date, default: Date.now },
    // Notification & delivery tracking
    adminNotificationSent: { type: Boolean, default: false },
    adminNotificationError: { type: String, default: null },
    notificationProviderUsed: { type: String, default: null },
    notificationRecipients: [{ type: String }],
    notificationAttempts: { type: Number, default: 0 },
    lastNotificationAttemptAt: { type: Date, default: null }
});
ReviewSchema.index({ status: 1, createdAt: -1 });
const Review = mongoose.model('Review', ReviewSchema);

async function sendReviewNotification(review, { isRetry = false } = {}) {
    if (!review) {
        return { emailDelivered: false, deliveryError: 'No review provided' };
    }

    // Idempotency: avoid sending duplicate emails unless explicitly requested via retry
    if (review.adminNotificationSent && !isRetry) {
        console.log(`[REVIEW NOTIFICATION] Skipping email dispatch for review ${review._id} - notification was already delivered.`);
        return {
            emailDelivered: true,
            alreadyDelivered: true,
            providerUsed: review.notificationProviderUsed,
            recipients: review.notificationRecipients
        };
    }

    // Safety limit on automatic retries
    if (!isRetry && (review.notificationAttempts || 0) >= 5) {
        console.warn(`[REVIEW NOTIFICATION] Skipping notification for review ${review._id} - reached max automatic attempts (${review.notificationAttempts}).`);
        return {
            emailDelivered: false,
            deliveryError: 'Maximum notification attempts exceeded without success.'
        };
    }

    const { recipientsCsv, recipientList } = getAdminEmailRecipients({ purpose: 'review' });
    if (!recipientsCsv || recipientList.length === 0) {
        const err = 'No valid admin recipients resolved for review notification.';
        console.error(`[REVIEW NOTIFICATION] ${err}`);
        review.notificationAttempts = (review.notificationAttempts || 0) + 1;
        review.lastNotificationAttemptAt = new Date();
        review.adminNotificationError = err;
        await review.save().catch(e => console.error('Error updating review:', e));
        return { emailDelivered: false, deliveryError: err };
    }

    const frontendBase = process.env.FRONTEND_URL || 'https://ashasuhasini.com';
    const approveLink = `${frontendBase}/review-management.html?id=${review._id}&token=${review.approvalToken}&action=approve`;
    const rejectLink = `${frontendBase}/review-management.html?id=${review._id}&token=${review.approvalToken}&action=reject`;

    const locationStr = [review.city, review.state, review.country].filter(Boolean).join(', ');
    const formattedDate = review.createdAt ? new Date(review.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

    const subject = `ACTION REQUIRED: New Review Submitted (${review.rating} Stars) - Asha Suhasini Mental Wellness`;
    const htmlBody = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px; background-color: #ffffff;">
            <div style="border-bottom: 2px solid #82a89d; padding-bottom: 16px; margin-bottom: 20px;">
                <h2 style="color: #2c4a3e; margin: 0; font-size: 22px;">New Review Pending Approval</h2>
                <p style="color: #666; margin: 4px 0 0 0; font-size: 14px;">A client submitted a review on ashasuhasini.com. Moderation is required before it appears publicly.</p>
            </div>

            <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                <tr>
                    <td style="padding: 8px 0; color: #555; width: 140px; font-weight: 600;">Reviewer Name:</td>
                    <td style="padding: 8px 0; color: #111; font-weight: 600;">${escapeHtml(review.name)}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Reviewer Email:</td>
                    <td style="padding: 8px 0;"><a href="mailto:${escapeHtml(review.email)}" style="color: #2c4a3e; text-decoration: underline;">${escapeHtml(review.email)}</a></td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Rating:</td>
                    <td style="padding: 8px 0; color: #f59e0b; font-weight: bold; font-size: 16px;">${'★'.repeat(review.rating)}${'☆'.repeat(5 - review.rating)} (${review.rating} / 5 Stars)</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Location:</td>
                    <td style="padding: 8px 0; color: #111;">${escapeHtml(locationStr || 'Not specified')}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Submitted At:</td>
                    <td style="padding: 8px 0; color: #111;">${formattedDate} (IST)</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Review ID:</td>
                    <td style="padding: 8px 0; color: #64748b; font-family: monospace; font-size: 13px;">${review._id}</td>
                </tr>
            </table>

            <div style="margin-top: 16px; margin-bottom: 24px;">
                <p style="color: #555; font-weight: 600; margin: 0 0 8px 0;">Review Message:</p>
                <blockquote style="margin: 0; padding: 16px; background-color: #f7faf9; border-left: 4px solid #82a89d; border-radius: 4px; color: #222; font-size: 15px; line-height: 1.6; white-space: pre-wrap;">"${escapeHtml(review.message)}"</blockquote>
            </div>

            <div style="border-top: 1px solid #e0e0e0; padding-top: 20px; text-align: center;">
                <p style="color: #475569; font-size: 14px; margin: 0 0 16px 0;">Click one of the secure links below to moderate this review on the website portal:</p>
                <div style="display: inline-block;">
                    <a href="${approveLink}" style="display: inline-block; padding: 12px 24px; background-color: #15803d; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; margin-right: 12px;">APPROVE REVIEW</a>
                    <a href="${rejectLink}" style="display: inline-block; padding: 12px 24px; background-color: #b91c1c; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600;">REJECT REVIEW</a>
                </div>
                <p style="color: #94a3b8; font-size: 12px; margin-top: 16px;">This secure approval link is valid for 7 days. Do not forward this email.</p>
            </div>
        </div>
    `;

    let emailDelivered = false;
    let deliveryError = null;
    let providerUsed = null;

    // 1. Primary provider: Google Apps Script Relay
    const relayUrl = process.env.GOOGLE_REVIEW_RELAY_URL;
    const relaySecret = process.env.GOOGLE_RELAY_SECRET;

    if (relayUrl && relaySecret) {
        try {
            let relayResponse = await fetch(relayUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(12000),
                body: JSON.stringify({
                    secret: relaySecret,
                    to: recipientsCsv,
                    replyTo: review.email,
                    subject: subject,
                    htmlBody: htmlBody
                }),
                redirect: 'manual'
            });

            if (relayResponse.status === 302 || relayResponse.status === 303) {
                const location = relayResponse.headers.get('location');
                if (location) {
                    relayResponse = await fetch(location, { method: 'GET' });
                }
            }

            if (relayResponse.ok) {
                const relayData = await relayResponse.json().catch(() => ({}));
                if (relayData.success && relayData.emailSent !== false) {
                    emailDelivered = true;
                    providerUsed = 'gas-relay';
                    deliveryError = null;
                } else {
                    deliveryError = relayData.error || relayData.emailError || 'Relay reported email failure';
                    checkAndLogMailboxQuotaWarning(deliveryError);
                }
            } else {
                deliveryError = `Google Relay HTTP ${relayResponse.status} ${relayResponse.statusText}`;
            }
        } catch (gasErr) {
            deliveryError = `Google Relay network error: ${gasErr.message}`;
        }
    } else {
        deliveryError = 'Google Relay URL or Secret is not configured in environment.';
    }

    // 2. Secondary fallback: Resend
    if (!emailDelivered && process.env.RESEND_API_KEY) {
        try {
            const resend = new Resend(process.env.RESEND_API_KEY);
            const resendResult = await resend.emails.send({
                from: process.env.RESEND_FROM || 'reviews@ashasuhasini.com',
                to: recipientList,
                replyTo: review.email,
                subject: subject,
                html: htmlBody
            });
            if (resendResult && !resendResult.error) {
                emailDelivered = true;
                providerUsed = 'resend';
                deliveryError = null;
            } else {
                deliveryError = resendResult.error ? JSON.stringify(resendResult.error) : 'Resend error';
                checkAndLogMailboxQuotaWarning(deliveryError);
            }
        } catch (resendErr) {
            deliveryError = `Resend exception: ${resendErr.message}`;
            checkAndLogMailboxQuotaWarning(deliveryError);
        }
    }

    // 3. Tertiary fallback: Nodemailer SMTP
    if (!emailDelivered && process.env.SMTP_USER && process.env.SMTP_PASS) {
        try {
            const transporter = nodemailer.createTransport({
                service: 'gmail',
                auth: {
                    user: process.env.SMTP_USER,
                    pass: process.env.SMTP_PASS
                }
            });
            await transporter.sendMail({
                from: process.env.SMTP_USER,
                to: recipientsCsv,
                replyTo: review.email,
                subject: subject,
                html: htmlBody
            });
            emailDelivered = true;
            providerUsed = 'smtp';
            deliveryError = null;
        } catch (smtpErr) {
            deliveryError = `SMTP exception: ${smtpErr.message}`;
            checkAndLogMailboxQuotaWarning(deliveryError);
        }
    }

    // Update review document with attempt and status
    review.notificationAttempts = (review.notificationAttempts || 0) + 1;
    review.lastNotificationAttemptAt = new Date();
    review.notificationRecipients = recipientList;

    if (emailDelivered) {
        review.adminNotificationSent = true;
        review.adminNotificationError = null;
        review.notificationProviderUsed = providerUsed;
        console.log(`[REVIEW NOTIFICATION] Successfully sent review notification via ${providerUsed} to ${recipientsCsv}`);
    } else {
        review.adminNotificationError = deliveryError ? String(deliveryError).slice(0, 500) : 'Notification delivery failed';
        console.error(`[REVIEW NOTIFICATION] Notification delivery failed for review ${review._id}: ${deliveryError}`);
    }

    try {
        await review.save();
    } catch (saveErr) {
        console.error('Failed to save review notification status to database:', saveErr);
    }

    return { emailDelivered, deliveryError, providerUsed };
}

app.post('/api/reviews', async (req, res) => {
    const { name, email, rating, message, country, state, city } = req.body;
    
    if (!name || !email || !rating || !message || !country || !state || !city) {
        return res.status(400).json({ error: 'All fields are required.' });
    }
    
    const normalizedEmail = email.trim().toLowerCase();

    try {
        const existingReview = await Review.findOne({
            email: normalizedEmail,
            status: { $in: ['pending', 'approved'] }
        });

        if (existingReview) {
            return res.status(409).json({ error: 'You have already submitted a review. You cannot submit another review while your existing review is pending or approved.' });
        }
    } catch (dbError) {
        console.error('Error checking for duplicate review:', dbError);
    }
    
    const numRating = parseInt(rating, 10);
    if (isNaN(numRating) || numRating < 1 || numRating > 5) {
        return res.status(400).json({ error: 'Rating must be an integer between 1 and 5.' });
    }
    
    if (message.length > 2000) {
        return res.status(400).json({ error: 'Review is too long.' });
    }

    try {
        const approvalToken = crypto.randomBytes(32).toString('hex');
        
        const newReview = new Review({
            name,
            email: normalizedEmail,
            rating: numRating,
            message,
            country,
            state,
            city,
            status: 'pending',
            approvalToken,
            tokenExpiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) // 7 days
        });
        
        const savedReview = await newReview.save();

        // Dispatch email notification in a non-blocking try-catch
        try {
            await sendReviewNotification(savedReview);
        } catch (emailErr) {
            console.error('Non-blocking error dispatching review notification:', emailErr);
        }
        
        // Review is securely stored in database; return success to client
        return res.status(200).json({ success: true, message: 'Review submitted and pending approval.' });
        
    } catch (error) {
        console.error('Error submitting review:', error);
        return res.status(500).json({ error: 'Failed to submit review.' });
    }
});

app.post('/api/reviews/retry-notification', async (req, res) => {
    const { id, token } = req.body;
    if (!id) {
        return res.status(400).json({ error: 'Review id is required.' });
    }

    try {
        const review = await Review.findById(id);
        if (!review) {
            return res.status(404).json({ error: 'Review not found.' });
        }

        // Validate token if review is pending and token is configured
        if (review.approvalToken && token && review.approvalToken !== token) {
            return res.status(403).json({ error: 'Invalid authentication token.' });
        }

        const result = await sendReviewNotification(review, { isRetry: true });
        return res.json({
            success: result.emailDelivered,
            emailDelivered: result.emailDelivered,
            providerUsed: result.providerUsed,
            error: result.deliveryError,
            attempts: review.notificationAttempts
        });
    } catch (error) {
        console.error('Error retrying review notification:', error);
        return res.status(500).json({ error: 'Server error retrying review notification.' });
    }
});

// Step 1: Verification / inspection endpoint (supports JSON for frontend SPA and redirect for direct browser clicks)
app.get('/api/reviews/action', async (req, res) => {
    const { id, token, action, format } = req.query;
    const isJson = (req.headers.accept && req.headers.accept.includes('application/json')) || format === 'json';
    const frontendBase = process.env.FRONTEND_URL || 'https://ashasuhasini.com';
    
    if (!id || !token) {
        if (isJson) {
            return res.status(400).json({ error: 'Missing required parameters: id and token.' });
        }
        return res.status(400).send('Missing required parameters: id and token.');
    }
    
    try {
        const review = await Review.findById(id);
        if (!review) {
            if (isJson) return res.status(404).json({ error: 'Review not found.' });
            return res.status(404).send('Review not found.');
        }
        
        // If this is a direct browser navigation, redirect to the frontend review-management portal
        if (!isJson) {
            const redirectUrl = `${frontendBase}/review-management.html?id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}${action ? `&action=${encodeURIComponent(action)}` : ''}`;
            return res.redirect(302, redirectUrl);
        }
        
        // JSON responses for the frontend page:
        if (review.status === 'approved') {
            return res.json({
                status: 'already_approved',
                message: 'This review has already been approved and published.',
                review: {
                    id: review._id,
                    name: review.name,
                    rating: review.rating,
                    message: review.message,
                    country: review.country,
                    state: review.state,
                    city: review.city,
                    createdAt: review.createdAt
                }
            });
        }
        
        if (review.status === 'rejected') {
            return res.json({
                status: 'already_rejected',
                message: 'This review has already been rejected.',
                review: {
                    id: review._id,
                    name: review.name,
                    rating: review.rating,
                    message: review.message,
                    country: review.country,
                    state: review.state,
                    city: review.city,
                    createdAt: review.createdAt
                }
            });
        }
        
        if (!review.approvalToken || review.approvalToken !== token) {
            return res.status(403).json({ error: 'Invalid or expired secure token.' });
        }
        
        if (review.tokenExpiry && review.tokenExpiry < new Date()) {
            return res.status(403).json({ error: 'This approval link has expired (7 days).' });
        }
        
        // Review is pending and token is valid
        return res.json({
            status: 'pending',
            review: {
                id: review._id,
                name: review.name,
                email: review.email,
                rating: review.rating,
                message: review.message,
                country: review.country,
                state: review.state,
                city: review.city,
                createdAt: review.createdAt
            }
        });
    } catch (error) {
        console.error('Moderation info error:', error);
        if (isJson) {
            return res.status(500).json({ error: 'Server error processing review moderation request.' });
        }
        res.status(500).send('Server error processing moderation.');
    }
});

// Step 2: Actually process the state mutation securely via POST
app.post('/api/reviews/action', async (req, res) => {
    const { id, token, action } = req.body;
    const isJson = req.is('application/json') || (req.headers.accept && req.headers.accept.includes('application/json'));
    const frontendBase = process.env.FRONTEND_URL || 'https://ashasuhasini.com';
    
    if (!id || !token || !action) {
        if (isJson) return res.status(400).json({ error: 'Missing required parameters: id, token, and action.' });
        return res.status(400).send('Missing required parameters.');
    }
    
    if (action !== 'approve' && action !== 'reject') {
        if (isJson) return res.status(400).json({ error: 'Invalid action. Must be approve or reject.' });
        return res.status(400).send('Invalid action.');
    }
    
    try {
        const review = await Review.findById(id);
        if (!review) {
            if (isJson) return res.status(404).json({ error: 'Review not found.' });
            return res.status(404).send('Review not found.');
        }
        
        // Handle duplicate / already-handled reviews gracefully
        if (review.status === 'approved') {
            if (action === 'approve') {
                if (isJson) {
                    return res.json({
                        success: true,
                        alreadyHandled: true,
                        status: 'approved',
                        message: 'This review has already been approved and published.'
                    });
                }
                return res.redirect(302, `${frontendBase}/review-management.html?id=${id}&status=already_approved`);
            } else {
                if (isJson) return res.status(400).json({ error: 'This review has already been approved.' });
                return res.status(400).send('This review has already been approved.');
            }
        }
        
        if (review.status === 'rejected') {
            if (action === 'reject') {
                if (isJson) {
                    return res.json({
                        success: true,
                        alreadyHandled: true,
                        status: 'rejected',
                        message: 'This review has already been rejected.'
                    });
                }
                return res.redirect(302, `${frontendBase}/review-management.html?id=${id}&status=already_rejected`);
            } else {
                if (isJson) return res.status(400).json({ error: 'This review has already been rejected.' });
                return res.status(400).send('This review has already been rejected.');
            }
        }
        
        if (!review.approvalToken || review.approvalToken !== token) {
            if (isJson) return res.status(403).json({ error: 'Invalid, reused, or expired secure token.' });
            return res.status(403).send('Invalid, reused, or expired secure token.');
        }
        
        if (review.tokenExpiry && review.tokenExpiry < new Date()) {
            if (isJson) return res.status(403).json({ error: 'This approval link has expired (7 days).' });
            return res.status(403).send('This approval link has expired (7 days).');
        }
        
        // Mutate status only upon authorized confirmation
        review.status = action === 'approve' ? 'approved' : 'rejected';
        review.approvalToken = null;
        review.tokenExpiry = null;
        await review.save();
        
        const successMsg = action === 'approve' ? 'Review approved and published successfully.' : 'Review rejected successfully.';
        
        if (isJson) {
            return res.json({
                success: true,
                status: review.status,
                message: successMsg
            });
        }
        
        return res.redirect(302, `${frontendBase}/review-management.html?id=${id}&status=success&action=${action}`);
    } catch (error) {
        console.error('Moderation POST error:', error);
        if (isJson) return res.status(500).json({ error: 'Server error processing review moderation.' });
        res.status(500).send('Server error processing moderation.');
    }
});

app.get('/api/reviews/stats', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        const stats = await Review.aggregate([
            { $match: { status: 'approved' } },
            {
                $group: {
                    _id: null,
                    totalRatings: { $sum: 1 },
                    averageRating: { $avg: "$rating" },
                    star1: { $sum: { $cond: [{ $eq: ["$rating", 1] }, 1, 0] } },
                    star2: { $sum: { $cond: [{ $eq: ["$rating", 2] }, 1, 0] } },
                    star3: { $sum: { $cond: [{ $eq: ["$rating", 3] }, 1, 0] } },
                    star4: { $sum: { $cond: [{ $eq: ["$rating", 4] }, 1, 0] } },
                    star5: { $sum: { $cond: [{ $eq: ["$rating", 5] }, 1, 0] } }
                }
            }
        ]);

        if (stats.length === 0) {
            return res.json({ averageRating: 0, totalRatings: 0, distribution: {1:0, 2:0, 3:0, 4:0, 5:0} });
        }

        const data = stats[0];
        res.json({
            averageRating: Number(data.averageRating.toFixed(2)),
            totalRatings: data.totalRatings,
            distribution: {
                1: data.star1, 2: data.star2, 3: data.star3, 4: data.star4, 5: data.star5
            }
        });
    } catch (error) {
        console.error('Error fetching review stats:', error);
        res.status(500).json({ error: 'Failed to fetch review stats.' });
    }
});

app.get('/api/reviews', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        let page = parseInt(req.query.page, 10) || 1;
        let limit = parseInt(req.query.limit, 10) || 10;
        if (page < 1) page = 1;
        if (limit < 1) limit = 10;
        if (limit > 20) limit = 20;

        const skip = (page - 1) * limit;

        const [reviews, total] = await Promise.all([
            Review.find({ status: 'approved' })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .select('name rating message country state city createdAt'),
            Review.countDocuments({ status: 'approved' })
        ]);

        const totalPages = Math.ceil(total / limit);

        res.json({
            reviews,
            pagination: {
                page,
                limit,
                total,
                totalPages,
                hasNextPage: page < totalPages,
                hasPreviousPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching reviews:', error);
        res.status(500).json({ error: 'Failed to fetch reviews.' });
    }
});
// --- End Review System ---

app.post('/api/book', async (req, res) => {
    const { name, email, date, slot, sessionFormat } = req.body;
    const rawService = req.body.serviceKey || req.body.service;

    const phone = req.body.phone ? String(req.body.phone).trim() : '';

    if (!name || !email || !date || !slot) {
        return res.status(400).json({ error: 'All fields are required.' });
    }

    const serviceData = getBackendServiceData(rawService);
    if (!serviceData) {
        return res.status(400).json({ error: 'Please select a valid service / therapy.' });
    }

    if (sessionFormat !== 'online') {
        return res.status(400).json({ error: 'Invalid session format. Only online sessions are available.' });
    }

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return res.status(400).json({ error: 'Invalid email address.' });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD).' });
    }

    const [yyyy, mm, dd] = date.split('-').map(Number);
    const bookingDate = new Date(Date.UTC(yyyy, mm - 1, dd));
    
    if (isNaN(bookingDate.getTime())) {
        return res.status(400).json({ error: 'Invalid date.' });
    }

    // Timezone check: India (IST is UTC +5:30)
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const nowIst = new Date(now.getTime() + istOffset);
    const todayIst = new Date(Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate()));

    if (bookingDate < todayIst) {
        return res.status(400).json({ error: 'Cannot book appointments in the past.' });
    }

    const durationMinutes = serviceData.durationMinutes || getServiceDurationMinutes(serviceData.name, serviceData.duration);

    if (!isValidSlotForService(date, slot, durationMinutes)) {
        return res.status(400).json({ error: 'Invalid or unavailable time slot for this service and date.' });
    }

    const parsedNew = parseSlotToTime(date, slot);
    if (!parsedNew) {
        return res.status(400).json({ error: 'Invalid time slot format.' });
    }

    // Check if slot has already passed today
    if (bookingDate.getTime() === todayIst.getTime()) {
        const currentIstMinutes = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes();
        if (parsedNew.minutesFromMidnight <= currentIstMinutes) {
            return res.status(400).json({ error: 'This time slot has already passed today.' });
        }
    }

    if (!process.env.MONGODB_URI) {
        return res.status(500).json({ error: 'Database not configured. Cannot process bookings.' });
    }

    try {
        const normalizedEmail = email.trim().toLowerCase();
        const approvalToken = crypto.randomBytes(32).toString('hex');
        const feedbackToken = crypto.randomBytes(32).toString('hex');
        const tokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
        const sessionStartTime = parsedNew.startIST;
        const sessionEndTime = new Date(sessionStartTime.getTime() + durationMinutes * 60 * 1000);

        // Query active bookings for interval conflict detection
        const activeBookings = await Booking.find({ date, status: { $in: ['pending', 'approved'] } });
        const newStart = parsedNew.minutesFromMidnight;
        const newEnd = newStart + durationMinutes;

        for (const existing of activeBookings) {
            const parsedExisting = parseSlotToTime(existing.date, existing.slot);
            if (!parsedExisting) continue;
            const existDur = existing.durationMinutes || getServiceDurationMinutes(existing.service, existing.duration);
            const existStart = parsedExisting.minutesFromMidnight;
            const existEnd = existStart + existDur;

            if (doIntervalsOverlap(newStart, newEnd, existStart, existEnd)) {
                return res.status(409).json({ error: 'This time slot overlaps with an existing booking. Please choose another.' });
            }
        }

        const newBooking = new Booking({ 
            name: name.trim(), 
            email: normalizedEmail, 
            phone: phone,
            date, 
            slot,
            sessionFormat: 'online',
            service: serviceData.name,
            duration: serviceData.duration,
            durationMinutes: durationMinutes,
            fee: serviceData.fee, // authoritatively locked from catalog
            feeFormatted: serviceData.feeFormatted, // authoritatively locked from catalog
            status: 'pending',
            paymentStatus: 'pending_payment',
            approvalToken,
            feedbackToken,
            sessionStartTime,
            sessionEndTime,
            tokenExpiry
        });
        
        try {
            await newBooking.save();
        } catch (saveError) {
            if (saveError.code === 11000) {
                return res.status(409).json({ error: 'This time slot has already been booked. Please choose another.' });
            }
            throw saveError;
        }

        // Send Email notification to Website Owner / Admin// Send Email notification to Website Owner / Admin
        const baseUrl = req.protocol + '://' + req.get('host');
        const approveLink = `${baseUrl}/api/book/action?id=${newBooking._id}&token=${approvalToken}&action=approve`;
        const rejectLink = `${baseUrl}/api/book/action?id=${newBooking._id}&token=${approvalToken}&action=reject`;
        const inspectLink = `${baseUrl}/api/book/action?id=${newBooking._id}&token=${approvalToken}`;

        const adminBookingSubject = `NEW BOOKING REQUEST: ${serviceData.name} - ${newBooking.name}`;
        const adminBookingHtml = `
            <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px; background-color: #ffffff;">
                <div style="border-bottom: 2px solid #82a89d; padding-bottom: 16px; margin-bottom: 20px;">
                    <h2 style="color: #2c4a3e; margin: 0; font-size: 22px;">NEW SESSION BOOKING REQUEST</h2>
                    <p style="color: #666; margin: 4px 0 0 0; font-size: 14px;">A client has submitted a booking request and is proceeding to payment.</p>
                </div>
                
                <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px; line-height: 1.6;">
                    <tr>
                        <td style="padding: 8px 0; color: #555; width: 175px; font-weight: 600;">Customer Full Name:</td>
                        <td style="padding: 8px 0; color: #111; font-weight: 600;">${escapeHtml(newBooking.name)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Customer Email Address:</td>
                        <td style="padding: 8px 0;"><a href="mailto:${escapeHtml(newBooking.email)}" style="color: #2c4a3e; text-decoration: underline;">${escapeHtml(newBooking.email)}</a></td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Customer Phone Number:</td>
                        <td style="padding: 8px 0; color: #111;">${escapeHtml(newBooking.phone || 'Not provided')}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Selected Service / Therapy:</td>
                        <td style="padding: 8px 0; color: #111;">${escapeHtml(newBooking.service)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Session Duration:</td>
                        <td style="padding: 8px 0; color: #111;">${escapeHtml(newBooking.duration)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Exact Consultation Fee:</td>
                        <td style="padding: 8px 0; color: #92400e; font-weight: bold; font-size: 16px;">${escapeHtml(newBooking.feeFormatted)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Booking Date and Time:</td>
                        <td style="padding: 8px 0; color: #111; font-weight: 600;">${escapeHtml(newBooking.date)} at ${escapeHtml(newBooking.slot)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Session Format:</td>
                        <td style="padding: 8px 0; color: #111;">Online Session</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Booking ID / Reference:</td>
                        <td style="padding: 8px 0; color: #555; font-family: monospace; font-size: 13px;">${newBooking._id}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">UTR / Transaction Ref:</td>
                        <td style="padding: 8px 0; color: #777; font-style: italic;">Awaiting client payment submission</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Payment Submission Time:</td>
                        <td style="padding: 8px 0; color: #777; font-style: italic;">N/A (pending)</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Current Booking Status:</td>
                        <td style="padding: 8px 0;"><span style="display:inline-block; padding:3px 8px; background:#fff3cd; color:#856404; border-radius:4px; font-weight:600; font-size:12px;">Pending</span></td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Current Payment Status:</td>
                        <td style="padding: 8px 0;"><span style="display:inline-block; padding:3px 8px; background:#f8d7da; color:#721c24; border-radius:4px; font-weight:600; font-size:12px;">Pending Payment</span></td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Payment Screenshot:</td>
                        <td style="padding: 8px 0; color: #777; font-style: italic;">N/A (pending)</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Request Submitted At:</td>
                        <td style="padding: 8px 0; color: #111;">${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} (IST)</td>
                    </tr>
                </table>

                <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 14px; margin-bottom: 20px;">
                    <p style="margin: 0; color: #334155; font-size: 13px; line-height: 1.5;">
                        <strong>Next Step:</strong> The client is now viewing the PhonePe QR code to pay <strong>${escapeHtml(newBooking.feeFormatted)}</strong>. You will receive a follow-up notification as soon as they submit their payment reference (UTR).
                    </p>
                </div>

                <div style="border-top: 1px solid #e0e0e0; padding-top: 16px; text-align: center;">
                    <p style="margin: 0 0 12px 0; font-size: 13px; color: #666;">Moderation Actions:</p>
                    <a href="${inspectLink}" style="display: inline-block; padding: 10px 18px; background-color: #82a89d; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px; margin: 4px;">Review Booking Details</a>
                    <a href="${approveLink}" style="display: inline-block; padding: 10px 18px; background-color: #2e7d32; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px; margin: 4px;">Approve Booking</a>
                    <a href="${rejectLink}" style="display: inline-block; padding: 10px 18px; background-color: #c62828; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px; margin: 4px;">Reject Booking</a>
                </div>
            </div>
        `;

        try {
            const notifyResult = await sendAdminBookingNotification({
                subject: adminBookingSubject,
                htmlBody: adminBookingHtml,
                replyTo: newBooking.email
            });
            newBooking.adminBookingNotificationSent = notifyResult.emailDelivered;
            newBooking.adminBookingNotificationError = notifyResult.deliveryError;
            await newBooking.save();
        } catch (emailErr) {
            console.error('Failed to send booking creation admin notification:', emailErr);
            newBooking.adminBookingNotificationError = emailErr.message;
            await newBooking.save();
        }

        res.status(200).json({ 
            success: true, 
            status: 'pending',
            paymentStatus: 'pending_payment',
            bookingId: newBooking._id.toString(),
            feedbackToken: newBooking.feedbackToken,
            sessionEndTime: newBooking.sessionEndTime ? newBooking.sessionEndTime.toISOString() : null,
            message: 'Your booking request has been submitted and is awaiting confirmation.',
            service: serviceData.name,
            duration: serviceData.duration,
            fee: serviceData.feeFormatted,
            feeAmount: serviceData.fee,
            date,
            slot,
            name: newBooking.name,
            email: normalizedEmail,
            phone: newBooking.phone
        });

    } catch (error) {
        console.error('Error processing booking:', error);
        res.status(500).json({ error: 'Failed to process booking.' });
    }
});

app.post('/api/book/payment', async (req, res) => {
    const { bookingId, utr, screenshot } = req.body;
    if (!bookingId || !utr) {
        return res.status(400).json({ error: 'Booking ID and UTR / Reference number are required.' });
    }

    const trimmedUtr = String(utr).trim();
    if (trimmedUtr.length < 6 || trimmedUtr.length > 35) {
        return res.status(400).json({ error: 'Please enter a valid UTR / Transaction Reference Number (6–35 characters).' });
    }

    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
    }

    try {
        const booking = await Booking.findById(bookingId);
        if (!booking) {
            return res.status(404).json({ error: 'Booking request not found.' });
        }

        if (booking.status === 'approved') {
            return res.status(400).json({ error: 'This booking has already been approved.' });
        }

        if (booking.status === 'rejected') {
            return res.status(400).json({ error: 'This booking has been rejected.' });
        }

        // Prevent duplicate UTR usage across other bookings
        const duplicateBooking = await Booking.findOne({ 
            utr: trimmedUtr, 
            _id: { $ne: booking._id },
            status: { $in: ['pending', 'approved'] }
        });
        if (duplicateBooking) {
            return res.status(409).json({ error: 'This UTR / Transaction Reference has already been submitted for another booking.' });
        }

        // Validate optional screenshot safely
        let validScreenshot = '';
        if (screenshot) {
            if (typeof screenshot === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(screenshot)) {
                if (screenshot.length <= 4 * 1024 * 1024) {
                    validScreenshot = screenshot;
                } else {
                    return res.status(400).json({ error: 'Payment screenshot exceeds 2MB limit.' });
                }
            } else {
                return res.status(400).json({ error: 'Invalid screenshot file format. Please upload JPG, PNG, or WEBP.' });
            }
        }

        booking.utr = trimmedUtr;
        booking.paymentStatus = 'pending_verification';
        booking.paymentSubmittedAt = new Date();
        if (!booking.feedbackToken) {
            booking.feedbackToken = crypto.randomBytes(32).toString('hex');
        }
        if (validScreenshot) {
            booking.paymentScreenshot = validScreenshot;
        }
        await booking.save();

        // Send email notification to Website Owner / Admin with all required details
        const baseUrl = req.protocol + '://' + req.get('host');
        const approveLink = `${baseUrl}/api/book/action?id=${booking._id}&token=${booking.approvalToken}&action=approve`;
        const rejectLink = `${baseUrl}/api/book/action?id=${booking._id}&token=${booking.approvalToken}&action=reject`;
        const inspectLink = `${baseUrl}/api/book/action?id=${booking._id}&token=${booking.approvalToken}`;
        const screenshotLink = `${baseUrl}/api/book/screenshot?id=${booking._id}&token=${booking.approvalToken}`;

        const paymentSubject = `ACTION REQUIRED: Payment Submitted (${booking.service}) - ${trimmedUtr}`;
        const paymentHtml = `
            <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px; background-color: #ffffff;">
                <div style="border-bottom: 2px solid #b45309; padding-bottom: 16px; margin-bottom: 20px;">
                    <h2 style="color: #92400e; margin: 0; font-size: 22px;">PAYMENT REFERENCE SUBMITTED</h2>
                    <p style="color: #666; margin: 4px 0 0 0; font-size: 14px;">A client has submitted payment details. Verification is required before approving.</p>
                </div>
                
                <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px; line-height: 1.6;">
                    <tr>
                        <td style="padding: 8px 0; color: #555; width: 175px; font-weight: 600;">Customer Full Name:</td>
                        <td style="padding: 8px 0; color: #111; font-weight: 600;">${escapeHtml(booking.name)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Customer Email Address:</td>
                        <td style="padding: 8px 0;"><a href="mailto:${escapeHtml(booking.email)}" style="color: #2c4a3e; text-decoration: underline;">${escapeHtml(booking.email)}</a></td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Customer Phone Number:</td>
                        <td style="padding: 8px 0; color: #111;">${escapeHtml(booking.phone || 'Not provided')}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Selected Service / Therapy:</td>
                        <td style="padding: 8px 0; color: #111;">${escapeHtml(booking.service)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Session Duration:</td>
                        <td style="padding: 8px 0; color: #111;">${escapeHtml(booking.duration)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Exact Consultation Fee:</td>
                        <td style="padding: 8px 0; color: #92400e; font-weight: bold; font-size: 16px;">${escapeHtml(booking.feeFormatted)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Booking Date and Time:</td>
                        <td style="padding: 8px 0; color: #111; font-weight: 600;">${escapeHtml(booking.date)} at ${escapeHtml(booking.slot)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Session Format:</td>
                        <td style="padding: 8px 0; color: #111;">Online Session</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Booking ID / Reference:</td>
                        <td style="padding: 8px 0; color: #555; font-family: monospace; font-size: 13px;">${booking._id}</td>
                    </tr>
                    <tr style="background-color: #fef3c7;">
                        <td style="padding: 10px 8px; color: #92400e; font-weight: 700;">Submitted UTR / Ref:</td>
                        <td style="padding: 10px 8px; color: #1e293b; font-family: monospace; font-weight: 700; font-size: 16px;">${escapeHtml(trimmedUtr)}</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Payment Submission Date/Time:</td>
                        <td style="padding: 8px 0; color: #111;">${booking.paymentSubmittedAt ? booking.paymentSubmittedAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} (IST)</td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Current Booking Status:</td>
                        <td style="padding: 8px 0;"><span style="display:inline-block; padding:3px 8px; background:#fff3cd; color:#856404; border-radius:4px; font-weight:600; font-size:12px;">Pending</span></td>
                    </tr>
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Current Payment Status:</td>
                        <td style="padding: 8px 0;"><span style="display:inline-block; padding:3px 8px; background:#fef3c7; color:#92400e; border-radius:4px; font-weight:700; font-size:12px;">Pending Verification</span></td>
                    </tr>
                    ${booking.paymentScreenshot ? `
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600; vertical-align: top;">Payment Screenshot:</td>
                        <td style="padding: 8px 0;">
                            <a href="${screenshotLink}" style="color: #2c4a3e; text-decoration: underline; font-weight: 600;">View Full Screenshot in Portal</a>
                            <div style="margin-top: 8px;">
                                <a href="${screenshotLink}" target="_blank" style="display: block;">
                                    <img src="${booking.paymentScreenshot}" style="max-width: 280px; max-height: 350px; border-radius: 6px; border: 1px solid #ddd; display: block;" alt="Payment Screenshot">
                                </a>
                            </div>
                        </td>
                    </tr>
                    ` : `
                    <tr>
                        <td style="padding: 8px 0; color: #555; font-weight: 600;">Payment Screenshot:</td>
                        <td style="padding: 8px 0; color: #777;">No screenshot uploaded (UTR only) — <a href="${screenshotLink}" style="color: #2c4a3e; text-decoration: underline; font-size: 13px;">View Details in Portal</a></td>
                    </tr>
                    `}
                </table>

                <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 6px; padding: 14px; margin-bottom: 20px;">
                    <p style="margin: 0; color: #065f46; font-size: 13.5px; line-height: 1.5;">
                        <strong>Verification Action Required:</strong> Verify that <strong>${escapeHtml(booking.feeFormatted)}</strong> has been received under UTR <strong>${escapeHtml(trimmedUtr)}</strong> in PhonePe business account (<strong>GULLA ASHA SUHASINI RAJA - 8019749608@ybl</strong>) or bank statement, then click APPROVE BOOKING below.
                    </p>
                </div>

                <div style="border-top: 1px solid #e0e0e0; padding-top: 16px; text-align: center;">
                    <a href="${screenshotLink}" style="display: inline-block; padding: 12px 20px; background-color: #2c4a3e; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px; margin: 4px;">VIEW SCREENSHOT &amp; VERIFY</a>
                    <a href="${approveLink}" style="display: inline-block; padding: 12px 20px; background-color: #2e7d32; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px; margin: 4px;">APPROVE BOOKING</a>
                    <a href="${rejectLink}" style="display: inline-block; padding: 12px 20px; background-color: #c62828; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 700; font-size: 14px; margin: 4px;">REJECT BOOKING</a>
                </div>
            </div>
        `;

        try {
            const notifyResult = await sendAdminBookingNotification({
                subject: paymentSubject,
                htmlBody: paymentHtml,
                replyTo: booking.email
            });
            booking.adminPaymentNotificationSent = notifyResult.emailDelivered;
            booking.adminPaymentNotificationError = notifyResult.deliveryError;
            await booking.save();
        } catch (emailErr) {
            console.error('Failed to send payment submission admin notification:', emailErr);
            booking.adminPaymentNotificationError = emailErr.message;
            await booking.save();
        }

        return res.status(200).json({
            success: true,
            message: 'Payment reference submitted successfully and is awaiting verification.',
            paymentStatus: 'Pending Verification',
            bookingId: booking._id.toString(),
            feedbackToken: booking.feedbackToken,
            service: booking.service,
            fee: booking.feeFormatted,
            date: booking.date,
            slot: booking.slot,
            utr: booking.utr
        });

    } catch (error) {
        console.error('Payment submission error:', error);
        return res.status(500).json({ error: 'Failed to record payment reference.' });
    }
});

app.get('/api/book/screenshot', async (req, res) => {
    const { id, token, raw } = req.query;

    if (!id || !token) {
        return res.status(400).send(`
            <!DOCTYPE html>
            <html lang="en">
            <head><meta charset="UTF-8"><title>Missing Parameters</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc;margin:0;}.card{background:#fff;padding:32px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,0.08);max-width:440px;text-align:center;}h2{color:#dc2626;margin-top:0;}p{color:#475569;}</style></head>
            <body><div class="card"><h2>Missing Parameters</h2><p>Both booking <code>id</code> and access <code>token</code> are required to view the payment screenshot.</p></div></body></html>
        `);
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).send(`
            <!DOCTYPE html>
            <html lang="en">
            <head><meta charset="UTF-8"><title>Invalid ID</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc;margin:0;}.card{background:#fff;padding:32px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,0.08);max-width:440px;text-align:center;}h2{color:#dc2626;margin-top:0;}p{color:#475569;}</style></head>
            <body><div class="card"><h2>Invalid ID</h2><p>The provided booking identifier format is invalid.</p></div></body></html>
        `);
    }

    try {
        const booking = await Booking.findById(id);
        if (!booking) {
            return res.status(404).send(`
                <!DOCTYPE html>
                <html lang="en">
                <head><meta charset="UTF-8"><title>Booking Not Found</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc;margin:0;}.card{background:#fff;padding:32px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,0.08);max-width:440px;text-align:center;}h2{color:#dc2626;margin-top:0;}p{color:#475569;}</style></head>
                <body><div class="card"><h2>Booking Not Found</h2><p>No booking record exists for the provided ID.</p></div></body></html>
            `);
        }

        if (!booking.approvalToken || booking.approvalToken !== token) {
            return res.status(403).send(`
                <!DOCTYPE html>
                <html lang="en">
                <head><meta charset="UTF-8"><title>Access Denied</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc;margin:0;}.card{background:#fff;padding:32px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,0.08);max-width:440px;text-align:center;}h2{color:#dc2626;margin-top:0;}p{color:#475569;}</style></head>
                <body><div class="card"><h2>Access Denied</h2><p>The secure access token is invalid or does not match this booking record.</p></div></body></html>
            `);
        }

        if (booking.tokenExpiry && booking.tokenExpiry < new Date()) {
            return res.status(403).send(`
                <!DOCTYPE html>
                <html lang="en">
                <head><meta charset="UTF-8"><title>Link Expired</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc;margin:0;}.card{background:#fff;padding:32px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,0.08);max-width:440px;text-align:center;}h2{color:#dc2626;margin-top:0;}p{color:#475569;}</style></head>
                <body><div class="card"><h2>Link Expired</h2><p>This secure screenshot viewing link has expired.</p></div></body></html>
            `);
        }

        // Handle raw image streaming (high-resolution full display)
        if (raw === '1' || raw === 'true') {
            if (!booking.paymentScreenshot) {
                return res.status(404).send('No payment screenshot was uploaded for this booking.');
            }

            const match = booking.paymentScreenshot.match(/^data:([^;]+);base64,(.+)$/);
            if (!match) {
                return res.status(400).send('Invalid stored screenshot format.');
            }

            const mimeType = match[1];
            const buffer = Buffer.from(match[2], 'base64');

            res.setHeader('Content-Type', mimeType);
            res.setHeader('Content-Length', buffer.length);
            res.setHeader('Cache-Control', 'private, max-age=3600');
            res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
            res.setHeader('X-Content-Type-Options', 'nosniff');
            return res.send(buffer);
        }

        // Render responsive portal HTML (Read-only; NEVER mutates booking or payment status)
        const baseUrl = req.protocol + '://' + req.get('host');
        const rawImageUrl = `${baseUrl}/api/book/screenshot?id=${id}&token=${token}&raw=1`;
        const approveActionUrl = `${baseUrl}/api/book/action?id=${id}&token=${token}&action=approve`;
        const rejectActionUrl = `${baseUrl}/api/book/action?id=${id}&token=${token}&action=reject`;

        const paymentStatusLabel = booking.paymentStatus === 'paid' 
            ? 'Paid & Verified' 
            : (booking.paymentStatus === 'pending_verification' ? 'Pending Verification' : (booking.paymentStatus === 'rejected' ? 'Rejected' : 'Pending Payment'));
        const paymentStatusColor = booking.paymentStatus === 'paid' 
            ? '#166534' 
            : (booking.paymentStatus === 'pending_verification' ? '#92400e' : (booking.paymentStatus === 'rejected' ? '#991b1b' : '#64748b'));
        const paymentStatusBg = booking.paymentStatus === 'paid' 
            ? '#dcfce7' 
            : (booking.paymentStatus === 'pending_verification' ? '#fef3c7' : (booking.paymentStatus === 'rejected' ? '#fee2e2' : '#f1f5f9'));

        const bookingStatusLabel = booking.status === 'approved' 
            ? 'Approved' 
            : (booking.status === 'rejected' ? 'Rejected' : 'Pending Review');
        const bookingStatusColor = booking.status === 'approved' ? '#166534' : (booking.status === 'rejected' ? '#991b1b' : '#854d0e');
        const bookingStatusBg = booking.status === 'approved' ? '#dcfce7' : (booking.status === 'rejected' ? '#fee2e2' : '#fef9c3');

        const submittedDateStr = booking.paymentSubmittedAt 
            ? new Date(booking.paymentSubmittedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' (IST)'
            : 'Pending client submission';

        return res.send(`
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Payment Verification Portal — Asha Suhasini Mental Wellness</title>
                <style>
                    * { box-sizing: border-box; }
                    body {
                        margin: 0;
                        padding: 24px 16px;
                        background: #f1f5f9;
                        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                        color: #1e293b;
                        line-height: 1.5;
                        min-height: 100vh;
                        display: flex;
                        justify-content: center;
                        align-items: flex-start;
                    }
                    .portal-container {
                        max-width: 680px;
                        width: 100%;
                        background: #ffffff;
                        border-radius: 12px;
                        box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.08), 0 8px 10px -6px rgba(0, 0, 0, 0.04);
                        overflow: hidden;
                        border: 1px solid #e2e8f0;
                    }
                    .portal-header {
                        background: #2c4a3e;
                        color: #ffffff;
                        padding: 24px 28px;
                        text-align: center;
                    }
                    .portal-header h1 {
                        margin: 0 0 6px 0;
                        font-size: 20px;
                        font-weight: 700;
                        letter-spacing: -0.01em;
                    }
                    .portal-header p {
                        margin: 0;
                        font-size: 13px;
                        color: #cbd5e1;
                        text-transform: uppercase;
                        letter-spacing: 0.05em;
                    }
                    .portal-body {
                        padding: 24px 28px;
                    }
                    .badge {
                        display: inline-block;
                        padding: 4px 10px;
                        border-radius: 9999px;
                        font-size: 12px;
                        font-weight: 700;
                        letter-spacing: 0.02em;
                    }
                    .info-grid {
                        width: 100%;
                        border-collapse: collapse;
                        margin-bottom: 24px;
                        font-size: 14px;
                    }
                    .info-grid tr {
                        border-bottom: 1px solid #f1f5f9;
                    }
                    .info-grid tr:last-child {
                        border-bottom: none;
                    }
                    .info-grid td {
                        padding: 10px 4px;
                        vertical-align: top;
                    }
                    .info-label {
                        color: #64748b;
                        width: 40%;
                        font-weight: 600;
                    }
                    .info-val {
                        color: #0f172a;
                        font-weight: 500;
                    }
                    .utr-highlight {
                        background: #fef3c7;
                        border-radius: 6px;
                        padding: 4px 8px;
                        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
                        font-weight: 700;
                        font-size: 15px;
                        color: #92400e;
                        display: inline-block;
                    }
                    .fee-highlight {
                        font-size: 16px;
                        font-weight: 700;
                        color: #2c4a3e;
                    }
                    .screenshot-card {
                        background: #f8fafc;
                        border: 1px solid #e2e8f0;
                        border-radius: 8px;
                        padding: 16px;
                        margin-bottom: 24px;
                        text-align: center;
                    }
                    .screenshot-title {
                        font-weight: 700;
                        font-size: 14px;
                        color: #334155;
                        margin: 0 0 12px 0;
                        text-transform: uppercase;
                        letter-spacing: 0.05em;
                    }
                    .screenshot-img-wrapper {
                        max-width: 100%;
                        overflow: hidden;
                        border-radius: 6px;
                        border: 1px solid #cbd5e1;
                        background: #ffffff;
                        display: inline-block;
                        box-shadow: 0 2px 8px rgba(0,0,0,0.06);
                    }
                    .screenshot-img-wrapper img {
                        display: block;
                        max-width: 100%;
                        height: auto;
                        max-height: 480px;
                        object-fit: contain;
                        margin: 0 auto;
                    }
                    .screenshot-actions {
                        margin-top: 14px;
                        display: flex;
                        justify-content: center;
                        gap: 12px;
                        flex-wrap: wrap;
                    }
                    .btn-raw {
                        display: inline-flex;
                        align-items: center;
                        gap: 6px;
                        padding: 8px 16px;
                        background: #ffffff;
                        color: #2c4a3e;
                        border: 1px solid #2c4a3e;
                        border-radius: 6px;
                        text-decoration: none;
                        font-size: 13px;
                        font-weight: 600;
                        transition: all 0.15s;
                    }
                    .btn-raw:hover {
                        background: #2c4a3e;
                        color: #ffffff;
                    }
                    .no-screenshot-card {
                        background: #fffbeb;
                        border: 1px solid #fde68a;
                        border-radius: 8px;
                        padding: 16px 20px;
                        margin-bottom: 24px;
                        text-align: left;
                    }
                    .no-screenshot-card h3 {
                        margin: 0 0 6px 0;
                        color: #92400e;
                        font-size: 15px;
                    }
                    .no-screenshot-card p {
                        margin: 0;
                        font-size: 13.5px;
                        color: #78350f;
                        line-height: 1.5;
                    }
                    .moderation-section {
                        border-top: 1px solid #e2e8f0;
                        padding-top: 20px;
                    }
                    .moderation-section h3 {
                        margin: 0 0 12px 0;
                        font-size: 15px;
                        color: #1e293b;
                        text-align: center;
                    }
                    .action-buttons {
                        display: flex;
                        gap: 12px;
                    }
                    .action-btn {
                        flex: 1;
                        padding: 14px;
                        border: none;
                        border-radius: 6px;
                        font-size: 15px;
                        font-weight: 700;
                        cursor: pointer;
                        text-align: center;
                        text-decoration: none;
                        color: #ffffff;
                        transition: opacity 0.15s;
                        display: block;
                    }
                    .action-btn:hover {
                        opacity: 0.9;
                    }
                    .btn-approve {
                        background: #16a34a;
                    }
                    .btn-reject {
                        background: #dc2626;
                    }
                    .status-banner {
                        padding: 14px;
                        border-radius: 6px;
                        text-align: center;
                        font-weight: 600;
                        font-size: 14px;
                    }
                    .status-approved {
                        background: #dcfce7;
                        color: #166534;
                        border: 1px solid #bbf7d0;
                    }
                    .status-rejected {
                        background: #fee2e2;
                        color: #991b1b;
                        border: 1px solid #fecaca;
                    }
                
                    .btn-loading { opacity: 0.7; pointer-events: none; }
                </style>
                <script>
                    document.addEventListener('DOMContentLoaded', function() {
                        document.querySelectorAll('form').forEach(function(f) {
                            f.addEventListener('submit', function() {
                                var btn = this.querySelector('button[type="submit"]');
                                if (btn) {
                                    btn.classList.add('btn-loading');
                                    btn.innerText = 'Processing moderation... please wait';
                                }
                            });
                        });
                    });
                </script>
            </head>
            <body>
                <div class="portal-container">
                    <div class="portal-header">
                        <h1>Asha Suhasini Mental Wellness</h1>
                        <p>Payment Verification Portal</p>
                    </div>
                    <div class="portal-body">
                        <table class="info-grid">
                            <tr>
                                <td class="info-label">Customer Name</td>
                                <td class="info-val">${escapeHtml(booking.name)}</td>
                            </tr>
                            <tr>
                                <td class="info-label">Customer Email</td>
                                <td class="info-val"><a href="mailto:${escapeHtml(booking.email)}" style="color: #2c4a3e; text-decoration: underline;">${escapeHtml(booking.email)}</a></td>
                            </tr>
                            <tr>
                                <td class="info-label">Customer Phone</td>
                                <td class="info-val">${escapeHtml(booking.phone || 'Not provided')}</td>
                            </tr>
                            <tr>
                                <td class="info-label">Selected Service</td>
                                <td class="info-val">${escapeHtml(booking.service || 'N/A')}</td>
                            </tr>
                            <tr>
                                <td class="info-label">Session Duration</td>
                                <td class="info-val">${escapeHtml(booking.duration || 'N/A')}</td>
                            </tr>
                            <tr>
                                <td class="info-label">Exact Consultation Fee</td>
                                <td class="info-val"><span class="fee-highlight">${escapeHtml(booking.feeFormatted || 'N/A')}</span></td>
                            </tr>
                            <tr>
                                <td class="info-label">Submitted UTR / Ref</td>
                                <td class="info-val">
                                    ${booking.utr ? `<span class="utr-highlight">${escapeHtml(booking.utr)}</span>` : '<span style="color:#94a3b8; font-style:italic;">Not submitted yet</span>'}
                                </td>
                            </tr>
                            <tr>
                                <td class="info-label">Booking Date & Time</td>
                                <td class="info-val">${escapeHtml(booking.date)} at ${escapeHtml(booking.slot)}</td>
                            </tr>
                            <tr>
                                <td class="info-label">Booking ID</td>
                                <td class="info-val" style="font-family: ui-monospace, monospace; font-size: 12.5px; color: #64748b;">${booking._id}</td>
                            </tr>
                            <tr>
                                <td class="info-label">Payment Submitted</td>
                                <td class="info-val">${submittedDateStr}</td>
                            </tr>
                            <tr>
                                <td class="info-label">Current Booking Status</td>
                                <td class="info-val">
                                    <span class="badge" style="background: ${bookingStatusBg}; color: ${bookingStatusColor};">${bookingStatusLabel}</span>
                                </td>
                            </tr>
                            <tr>
                                <td class="info-label">Current Payment Status</td>
                                <td class="info-val">
                                    <span class="badge" style="background: ${paymentStatusBg}; color: ${paymentStatusColor};">${paymentStatusLabel}</span>
                                </td>
                            </tr>
                        </table>

                        ${booking.paymentScreenshot ? `
                        <div class="screenshot-card">
                            <div class="screenshot-title">Uploaded Payment Screenshot</div>
                            <div class="screenshot-img-wrapper">
                                <a href="${rawImageUrl}" target="_blank" title="Click to view full image">
                                    <img src="${booking.paymentScreenshot}" alt="Payment Screenshot for booking ${booking._id}">
                                </a>
                            </div>
                            <div class="screenshot-actions">
                                <a href="${rawImageUrl}" target="_blank" class="btn-raw">
                                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
                                    Open Full-Res Image
                                </a>
                            </div>
                        </div>
                        ` : `
                        <div class="no-screenshot-card">
                            <h3>No Payment Screenshot Uploaded</h3>
                            <p>
                                The client completed payment submission using UTR reference only (<strong>${escapeHtml(booking.utr || 'N/A')}</strong>) without attaching a screenshot image.<br>
                                Please verify that <strong>${escapeHtml(booking.feeFormatted || 'the consultation fee')}</strong> was received under UTR <strong>${escapeHtml(booking.utr || 'N/A')}</strong> directly in your PhonePe Business account (<strong>8019749608@ybl</strong>) or bank statement.
                            </p>
                        </div>
                        `}

                        <div class="moderation-section">
                            ${booking.status === 'pending' ? `
                                <h3>Moderation Action</h3>
                                <div class="action-buttons">
                                    <form method="POST" action="${approveActionUrl}" style="flex: 1; margin: 0;">
                                        <input type="hidden" name="id" value="${id}">
                                        <input type="hidden" name="token" value="${token}">
                                        <input type="hidden" name="action" value="approve">
                                        <button type="submit" class="action-btn btn-approve">APPROVE BOOKING</button>
                                    </form>
                                    <form method="POST" action="${rejectActionUrl}" style="flex: 1; margin: 0;">
                                        <input type="hidden" name="id" value="${id}">
                                        <input type="hidden" name="token" value="${token}">
                                        <input type="hidden" name="action" value="reject">
                                        <button type="submit" class="action-btn btn-reject">REJECT BOOKING</button>
                                    </form>
                                </div>
                            ` : (booking.status === 'approved' ? `
                                <div class="status-banner status-approved">✓ This booking has already been approved.</div>
                            ` : `
                                <div class="status-banner status-rejected">✗ This booking has already been rejected.</div>
                            `)}
                        </div>
                    </div>
                </div>
            </body>
            </html>
        `);

    } catch (error) {
        console.error('Screenshot portal error:', error);
        return res.status(500).send('Server error loading screenshot portal.');
    }
});

app.get('/api/book/action', async (req, res) => {
    const { id, token, action } = req.query;
    
    if (!id || !token) {
        return res.status(400).send('Missing required parameters: id and token are required.');
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).send('Invalid booking ID parameter.');
    }
    
    try {
        const booking = await Booking.findById(id);
        if (!booking) return res.status(404).send('Booking not found.');
        
        const cardStyle = "font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 500px; margin: 40px auto; padding: 30px; border-radius: 12px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); background-color: #ffffff;";
        const pageStyle = "background-color: #f4f7f6; min-height: 100vh; padding: 20px; margin: 0; display: flex; align-items: center; justify-content: center;";
        
        if (booking.status === 'approved') {
            return res.send(`
                <body style="${pageStyle}">
                <div style="${cardStyle} text-align: center;">
                    <h2 style="color: #2e7d32; margin-top: 0;">Booking Already Approved</h2>
                    <p style="color: #555; line-height: 1.6;">This booking was already approved successfully.</p>
                </div>
                </body>
            `);
        }
        
        if (booking.status === 'rejected') {
            return res.send(`
                <body style="${pageStyle}">
                <div style="${cardStyle} text-align: center;">
                    <h2 style="color: #c62828; margin-top: 0;">Booking Already Rejected</h2>
                    <p style="color: #555; line-height: 1.6;">This booking was already rejected.</p>
                </div>
                </body>
            `);
        }
        
        if (!booking.approvalToken || booking.approvalToken !== token) {
            return res.status(403).send(`
                <body style="${pageStyle}">
                <div style="${cardStyle} text-align: center;">
                    <h2 style="color: #c62828; margin-top: 0;">Invalid Token</h2>
                    <p style="color: #555;">This secure link is invalid, expired, or has already been used.</p>
                </div>
                </body>
            `);
        }
        
        if (booking.tokenExpiry && booking.tokenExpiry < new Date()) {
            return res.status(403).send(`
                <body style="${pageStyle}">
                <div style="${cardStyle} text-align: center;">
                    <h2 style="color: #c62828; margin-top: 0;">Link Expired</h2>
                    <p style="color: #555;">This approval link has expired.</p>
                </div>
                </body>
            `);
        }
        
        res.send(`
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Booking Moderation</title>
                <style>
                    body { background-color: #f4f7f6; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; margin: 0; padding: 20px; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
                    .card { background: #fff; max-width: 450px; width: 100%; padding: 30px; border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,0.08); }
                    .header { text-align: center; margin-bottom: 25px; }
                    .header h2 { color: #333; margin: 0 0 5px 0; font-size: 24px; }
                    .header p { color: #666; margin: 0; font-size: 14px; text-transform: uppercase; letter-spacing: 1px; }
                    .details { background: #f9f9f9; padding: 20px; border-radius: 8px; margin-bottom: 25px; }
                    .detail-row { margin-bottom: 12px; }
                    .detail-row:last-child { margin-bottom: 0; }
                    .detail-label { display: block; font-size: 12px; color: #777; text-transform: uppercase; margin-bottom: 4px; }
                    .detail-value { font-size: 16px; color: #222; font-weight: 500; word-break: break-word; }
                    .actions { display: flex; flex-direction: column; gap: 15px; }
                    .btn { display: block; width: 100%; padding: 15px 20px; border: none; border-radius: 8px; font-size: 16px; font-weight: bold; color: white; cursor: pointer; transition: opacity 0.2s; text-align: center; box-sizing: border-box; }
                    .btn:hover { opacity: 0.9; }
                    .btn-approve { background-color: #2e7d32; }
                    .btn-reject { background-color: #c62828; }
                </style>
            </head>
            <body>
                <div class="card">
                    <div class="header">
                        <h2>Asha Suhasini Mental Wellness</h2>
                        <p>Booking Moderation</p>
                    </div>
                    
                    <div class="details">
                        <div class="detail-row">
                            <span class="detail-label">Client</span>
                            <div class="detail-value">${escapeHtml(booking.name)}<br><span style="font-size: 14px; font-weight: normal; color: #555;">${escapeHtml(booking.email)}</span></div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Client Phone</span>
                            <div class="detail-value">${escapeHtml(booking.phone || 'Not provided')}</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Selected Service</span>
                            <div class="detail-value">${escapeHtml(booking.service || 'N/A')}</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Session Duration</span>
                            <div class="detail-value">${escapeHtml(booking.duration || 'N/A')}</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Amount Payable</span>
                            <div class="detail-value" style="font-weight: bold; color: #92400e; font-size: 18px;">${escapeHtml(booking.feeFormatted || 'N/A')}</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Date & Time</span>
                            <div class="detail-value">${escapeHtml(booking.date)} at ${escapeHtml(booking.slot)}</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Session Format</span>
                            <div class="detail-value">Online Session</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Booking ID</span>
                            <div class="detail-value" style="font-family: monospace; font-size: 13px;">${booking._id}</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Payment Status</span>
                            <div class="detail-value" style="font-weight: bold; color: ${booking.paymentStatus === 'paid' ? '#2e7d32' : (booking.paymentStatus === 'pending_verification' ? '#b45309' : '#c62828')};">
                                ${booking.paymentStatus === 'paid' ? 'Paid & Verified' : (booking.paymentStatus === 'pending_verification' ? 'Pending Verification' : 'Pending Payment')}
                            </div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Submitted UTR / Ref Number</span>
                            <div class="detail-value" style="font-family: monospace; font-size: 16px; font-weight: bold; color: #1e293b;">${escapeHtml(booking.utr || 'Not submitted yet')}</div>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Payment Submitted At</span>
                            <div class="detail-value">${booking.paymentSubmittedAt ? booking.paymentSubmittedAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' (IST)' : 'N/A (pending)'}</div>
                        </div>
                        ${booking.paymentScreenshot ? `
                        <div class="detail-row">
                            <span class="detail-label">Payment Screenshot</span>
                            <div style="margin-top: 8px;">
                                <a href="/api/book/screenshot?id=${id}&token=${token}" target="_blank">
                                    <img src="${booking.paymentScreenshot}" style="max-width: 100%; max-height: 350px; border-radius: 8px; border: 1px solid #ddd; display: block;" alt="Payment Screenshot">
                                </a>
                                <p style="margin: 6px 0 0 0; font-size: 13px;">
                                    <a href="/api/book/screenshot?id=${id}&token=${token}" target="_blank" style="color: #2c4a3e; font-weight: 600; text-decoration: underline;">Open Full Screenshot Viewer</a>
                                </p>
                            </div>
                        </div>
                        ` : ''}
                    </div>
                    
                    <div class="actions">
                        <form method="POST" action="/api/book/action?id=${id}&token=${token}&action=approve" style="margin: 0;">
                            <input type="hidden" name="id" value="${id}">
                            <input type="hidden" name="token" value="${token}">
                            <input type="hidden" name="action" value="approve">
                            <button type="submit" class="btn btn-approve">Confirm Approve</button>
                        </form>
                        <form method="POST" action="/api/book/action?id=${id}&token=${token}&action=reject" style="margin: 0;">
                            <input type="hidden" name="id" value="${id}">
                            <input type="hidden" name="token" value="${token}">
                            <input type="hidden" name="action" value="reject">
                            <button type="submit" class="btn btn-reject">Confirm Reject</button>
                        </form>
                    </div>
                </div>
                <script>
                    document.querySelectorAll('form').forEach(function(form) {
                        form.addEventListener('submit', function() {
                            const btn = this.querySelector('button');
                            if (btn) {
                                btn.disabled = true;
                                btn.style.opacity = '0.6';
                                btn.textContent = 'Processing request...';
                            }
                        });
                    });
                </script>
            </body>
            </html>
        `);
    } catch (error) {
        console.error('Booking action GET error:', error);
        res.status(500).send('Server error loading moderation page.');
    }

});

app.post('/api/book/action', async (req, res) => {
    const body = req.body || {};
    const query = req.query || {};
    
    const id = body.id || query.id;
    const token = body.token || query.token;
    const action = body.action || query.action;
    
    if (!id || !token || !action) {
        return res.status(400).send('Missing required parameters.');
    }
    
    if (action !== 'approve' && action !== 'reject') {
        return res.status(400).send('Invalid action.');
    }
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).send('Invalid booking ID format.');
    }

    const targetStatus = action === 'approve' ? 'approved' : 'rejected';
    const targetPaymentStatus = action === 'approve' ? 'paid' : 'rejected';
    
    try {
        let booking = await Booking.findOne({ _id: id, approvalToken: token });
        if (!booking) {
            const checkBooking = await Booking.findById(id);
            if (!checkBooking) return res.status(404).send('Booking not found.');
            if (checkBooking.status === 'approved') return res.send('<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: green;">This booking has already been approved.</h2><p>No further action is required.</p></div>');
            if (checkBooking.status === 'rejected') return res.send('<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: red;">This booking has already been rejected.</h2><p>No further action is required.</p></div>');
            return res.status(403).send('<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: red;">Invalid or expired token.</h2></div>');
        }

        if (booking.status === 'pending') {
            // Atomic update to prevent race conditions
            booking = await Booking.findOneAndUpdate(
                { _id: id, approvalToken: token, status: 'pending' },
                { $set: { status: targetStatus, paymentStatus: targetPaymentStatus, actionTimestamp: new Date() } },
                { new: true }
            );
            
            if (!booking) {
                // Lost the race condition
                const checkBooking = await Booking.findById(id);
                if (checkBooking.status === 'approved') return res.send('<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: green;">This booking has already been approved.</h2><p>No further action is required.</p></div>');
                if (checkBooking.status === 'rejected') return res.send('<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: red;">This booking has already been rejected.</h2><p>No further action is required.</p></div>');
                return res.status(403).send('Invalid token.');
            }
        } else if (booking.status === targetStatus) {
            if (action === 'approve' && booking.calendarEventId && booking.meetingUrl && booking.confirmationEmailSent && booking.therapistConfirmationEmailSent) {
                booking.approvalToken = null;
                booking.tokenExpiry = null;
                await booking.save();
                return res.send('<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: green;">This booking has already been approved and confirmed.</h2><p>All side effects (Calendar, Meet, Email) were successful.</p></div>');
            }
            
            const lockCutoff = new Date(Date.now() - 45 * 1000);
            const updatedBooking = await Booking.findOneAndUpdate(
                {
                    _id: id,
                    $or: [
                        { actionTimestamp: null },
                        { actionTimestamp: { $exists: false } },
                        { actionTimestamp: { $lt: lockCutoff } }
                    ]
                },
                { $set: { actionTimestamp: new Date(), paymentStatus: targetPaymentStatus } },
                { new: true }
            );

            if (!updatedBooking) {
                return res.send(`<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: #f57c00;">Booking is currently processing...</h2><p>Another administrator has already approved this and the system is currently generating the Calendar and Meet links. Please check your email shortly.</p></div>`);
            }
            booking = updatedBooking;
        } else if (booking.status !== targetStatus) {
            return res.send(`<div style="font-family: sans-serif; text-align: center; margin-top: 50px;"><h2 style="color: red;">This booking has already been ${booking.status}.</h2></div>`);
        }

        // Send email/calendar to customer via GAS relay
        const relayUrl = process.env.GOOGLE_REVIEW_RELAY_URL;
        const relaySecret = process.env.GOOGLE_RELAY_SECRET;
        
        let customerEmailStatus = '';
        let therapistEmailStatus = '';
        let calendarStatus = '';
        let sideEffectsSuccess = false;
        
        if (relayUrl && relaySecret) {
            const subject = action === 'approve' 
                ? 'Booking Confirmation - Asha Suhasini Mental Wellness'
                : 'Booking Request Update - Asha Suhasini Mental Wellness';
                
            let htmlBody = '';
            if (action === 'approve') {
                htmlBody = `<h2>Your Session is Confirmed</h2>
                   <p>Hello ${escapeHtml(booking.name)},</p>
                   <p>Your online mental wellness session has been confirmed and payment has been verified.</p>
                   <p><strong>Client Name:</strong> ${escapeHtml(booking.name)}</p>
                   <p><strong>Client Email:</strong> ${escapeHtml(booking.email)}</p>
                   ${booking.phone ? `<p><strong>Client Phone:</strong> ${escapeHtml(booking.phone)}</p>` : ''}
                   <p><strong>Selected Service:</strong> ${escapeHtml(booking.service || 'Mental Wellness Session')}</p>
                   <p><strong>Session Duration:</strong> ${escapeHtml(booking.duration || '45–60 min')}</p>
                   <p><strong>Consultation Fee:</strong> ${escapeHtml(booking.feeFormatted || '')}</p>
                   ${booking.utr ? `<p><strong>Payment Reference (UTR):</strong> ${escapeHtml(booking.utr)}</p>` : ''}
                   <p><strong>Session Date:</strong> ${escapeHtml(booking.date)}</p>
                   <p><strong>Session Time:</strong> ${escapeHtml(booking.slot)}</p>
                   <p><strong>Session Format:</strong> Online Session</p>
                   <p><strong>Payment Status:</strong> Verified & Confirmed</p>
                   <br>
                   <p><a href="{{MEET_URL}}" style="padding:10px 20px; background-color:#2e7d32; color:white; text-decoration:none; border-radius:5px; display:inline-block; font-weight:bold;">JOIN GOOGLE MEET</a></p>
                   <br><p>We look forward to speaking with you.</p>`;
            } else {
                htmlBody = `<h2>Booking Request Update</h2>
                   <p>Dear ${escapeHtml(booking.name)},</p>
                   <p>Your requested online session could not be confirmed for the selected time slot.</p>
                   <p><strong>Selected Service:</strong> ${escapeHtml(booking.service || 'Mental Wellness Session')}</p>
                   <p><strong>Requested Date:</strong> ${escapeHtml(booking.date)} at ${escapeHtml(booking.slot)}</p>
                   ${booking.utr ? `<p><strong>Payment Reference (UTR):</strong> ${escapeHtml(booking.utr)}</p>` : ''}
                   <p>Please visit the website to submit another booking request for an alternative date and time, or reply to this email for assistance.</p>`;
            }

            let createCalendarEvent = null;
            if (action === 'approve' && !booking.calendarEventCreated && booking.date && booking.slot) {
                try {
                    const parsed = parseSlotToTime(booking.date, booking.slot);
                    if (parsed) {
                        const durMin = booking.durationMinutes || getServiceDurationMinutes(booking.service, booking.duration);
                        const startIST = parsed.startIST;
                        const endIST = new Date(startIST.getTime() + durMin * 60 * 1000); // Service-based duration

                        createCalendarEvent = {
                            bookingId: booking._id.toString(),
                            title: `${booking.service || 'Mental Wellness Session'} - ${booking.name}`,
                            startTime: startIST.toISOString(),
                            endTime: endIST.toISOString(),
                            guestEmail: booking.email,
                            therapistEmail: 'asha.suhasinim@gmail.com'
                        };
                    }
                } catch(err) {
                    console.error("Failed to parse dates for calendar", err);
                }
            }

            // --- 1. PROCESS CUSTOMER EMAIL & CALENDAR ---// --- 1. PROCESS CUSTOMER EMAIL & CALENDAR ---
            if (!booking.confirmationEmailSent || (action === 'approve' && !booking.calendarEventCreated)) {
                try {
                    const payload = {
                        secret: relaySecret,
                        subject: subject,
                        htmlBody: htmlBody,
                        to: booking.email,
                        replaceMeetPlaceholder: action === 'approve'
                    };

                    if (createCalendarEvent) {
                        payload.createCalendarEvent = createCalendarEvent;
                    }
                    if (booking.calendarEventId) {
                        payload.calendarEventId = booking.calendarEventId;
                    }
                    if (booking.meetingUrl) {
                        payload.meetingUrl = booking.meetingUrl;
                    }

                    let relayResponse = await fetch(relayUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        signal: AbortSignal.timeout(15000),
                        body: JSON.stringify(payload),
                        redirect: 'manual'
                    });

                    if (relayResponse.status === 302 || relayResponse.status === 303) {
                        const location = relayResponse.headers.get('location');
                        if (location) {
                            relayResponse = await fetch(location, { method: 'GET' });
                        }
                    }

                    let relayData = null;
                    try {
                        const text = await relayResponse.text();
                        if (text) relayData = JSON.parse(text);
                    } catch (e) {
                        console.error('Relay response was not JSON:', e);
                    }

                    if (!relayResponse.ok && !relayData) {
                        console.error('Google Relay HTTP Error sending customer email:', relayResponse.status);
                        customerEmailStatus = '<p style="color: #c62828;">Error: Failed to contact Google Apps Script relay for customer.</p>';
                        booking.confirmationError = `HTTP ${relayResponse.status}`;
                    } else {
                        relayData = relayData || {};
                        if (action === 'approve') {
                            if (relayData.calendarEventId) {
                                booking.calendarEventId = relayData.calendarEventId;
                                booking.meetingUrl = relayData.meetingUrl;
                                booking.calendarEventCreated = true;
                                calendarStatus = `<p>Google Calendar event created.</p>`;
                                if (booking.meetingUrl) {
                                    calendarStatus += `<p>Google Meet link created: <a href="${booking.meetingUrl}" target="_blank">Join Google Meet</a></p>`;
                                }
                            } else if (relayData.calendarError) {
                                calendarStatus = `<p style="color: #c62828;">Calendar creation failed: ${relayData.calendarError}.</p>`;
                                booking.confirmationError = relayData.calendarError;
                            }
                        }
                        
                        if (relayData.success) {
                            customerEmailStatus = '<p>Customer has been notified via email.</p>';
                            booking.confirmationEmailSent = true;
                            booking.confirmationError = null;
                        } else {
                            let errMsg = relayData.error || 'Operation incomplete';
                            if (relayData.emailError) errMsg += ' - ' + relayData.emailError;
                            customerEmailStatus = `<p style="color: #c62828;">Customer Email Error: ${errMsg}</p>`;
                            booking.confirmationError = errMsg;
                        }
                    }
                    // Save intermediate state so calendarEventId is persisted immediately
                    await booking.save();
                } catch (emailError) {
                    console.error('Customer email relay failed:', emailError);
                    customerEmailStatus = '<p style="color: #c62828;">Error: Server failed to execute customer relay request.</p>';
                    booking.confirmationError = emailError.toString();
                }
            } else {
                if (booking.confirmationEmailSent) {
                    customerEmailStatus = '<p>Customer has already been notified via email.</p>';
                }
            }

            // --- 2. PROCESS THERAPIST / ADMIN NOTIFICATION EMAIL ---
            if (action === 'approve' && booking.calendarEventCreated && booking.meetingUrl && !booking.therapistConfirmationEmailSent) {
                try {
                    const therapistSubject = `NEW SESSION CONFIRMED - Asha Suhasini Mental Wellness`;
                    const therapistHtmlBody = `<h2>New Session Confirmed</h2>
                        <p>A new online session has been confirmed and scheduled with verified payment.</p>
                        <hr>
                        <p><strong>Client Name:</strong> ${escapeHtml(booking.name)}</p>
                        <p><strong>Client Email:</strong> ${escapeHtml(booking.email)}</p>
                        <p><strong>Client Phone:</strong> ${escapeHtml(booking.phone || 'Not provided')}</p>
                        <p><strong>Selected Service:</strong> ${escapeHtml(booking.service || 'Mental Wellness Consultation')}</p>
                        <p><strong>Session Duration:</strong> ${escapeHtml(booking.duration || '45–60 min')}</p>
                        <p><strong>Consultation Fee:</strong> ${escapeHtml(booking.feeFormatted || '')}</p>
                        ${booking.utr ? `<p><strong>Payment Reference (UTR):</strong> ${escapeHtml(booking.utr)}</p>` : ''}
                        <p><strong>Session Date:</strong> ${escapeHtml(booking.date)}</p>
                        <p><strong>Session Time:</strong> ${escapeHtml(booking.slot)}</p>
                        <p><strong>Session Format:</strong> Online Session</p>
                        <p><strong>Booking Status:</strong> Approved</p>
                        <p><strong>Payment Status:</strong> Verified & Confirmed</p>
                        <hr>
                        <p>&#10003; Google Calendar event created successfully.</p>
                        <p>&#10003; Client email (${escapeHtml(booking.email)}) added as guest.</p>
                        <br>
                        <p><a href="{{MEET_URL}}" style="padding:10px 20px; background-color:#1a73e8; color:white; text-decoration:none; border-radius:5px; display:inline-block; font-weight:bold;">JOIN GOOGLE MEET</a></p>
                        <br><p>This is a confirmed upcoming session.</p>`;

                    const therapistPayload = {
                        secret: relaySecret,
                        subject: therapistSubject,
                        htmlBody: therapistHtmlBody,
                        to: 'asha.suhasinim@gmail.com',
                        replaceMeetPlaceholder: true,
                        meetingUrl: booking.meetingUrl
                    };

                    let relayResponse = await fetch(relayUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        signal: AbortSignal.timeout(12000),
                        body: JSON.stringify(therapistPayload),
                        redirect: 'manual'
                    });

                    if (relayResponse.status === 302 || relayResponse.status === 303) {
                        const location = relayResponse.headers.get('location');
                        if (location) {
                            relayResponse = await fetch(location, { method: 'GET' });
                        }
                    }

                    let relayData = null;
                    try {
                        const text = await relayResponse.text();
                        if (text) relayData = JSON.parse(text);
                    } catch (e) {
                        console.error('Therapist relay response was not JSON:', e);
                    }

                    if (!relayResponse.ok && !relayData) {
                        console.error('Google Relay HTTP Error sending therapist email:', relayResponse.status);
                        therapistEmailStatus = '<p style="color: #c62828;">Error: Failed to contact Google Apps Script relay for therapist.</p>';
                        booking.therapistConfirmationError = `HTTP ${relayResponse.status}`;
                    } else {
                        relayData = relayData || {};
                        if (relayData.success) {
                            therapistEmailStatus = '<p>Therapist has been notified via email.</p>';
                            booking.therapistConfirmationEmailSent = true;
                            booking.therapistConfirmationError = null;
                        } else {
                            let errMsg = relayData.error || 'Operation incomplete';
                            if (relayData.emailError) errMsg += ' - ' + relayData.emailError;
                            therapistEmailStatus = `<p style="color: #c62828;">Therapist Email Error: ${errMsg}</p>`;
                            booking.therapistConfirmationError = errMsg;
                        }
                    }
                } catch (emailError) {
                    console.error('Therapist email relay failed:', emailError);
                    therapistEmailStatus = '<p style="color: #c62828;">Error: Server failed to execute therapist relay request.</p>';
                    booking.therapistConfirmationError = emailError.toString();
                }
            } else if (action === 'reject' && !booking.therapistConfirmationEmailSent) {
                try {
                    const therapistRejectSubject = `SESSION BOOKING REJECTED - Asha Suhasini Mental Wellness`;
                    const therapistRejectHtml = `
                        <h2>Session Booking Rejected</h2>
                        <p>The following booking request has been rejected and the slot released.</p>
                        <hr>
                        <p><strong>Client Name:</strong> ${escapeHtml(booking.name)}</p>
                        <p><strong>Client Email:</strong> ${escapeHtml(booking.email)}</p>
                        <p><strong>Client Phone:</strong> ${escapeHtml(booking.phone || 'Not provided')}</p>
                        <p><strong>Selected Service:</strong> ${escapeHtml(booking.service || 'Mental Wellness Consultation')}</p>
                        <p><strong>Session Duration:</strong> ${escapeHtml(booking.duration || '45–60 min')}</p>
                        <p><strong>Consultation Fee:</strong> ${escapeHtml(booking.feeFormatted || '')}</p>
                        ${booking.utr ? `<p><strong>Payment Reference (UTR):</strong> ${escapeHtml(booking.utr)}</p>` : ''}
                        <p><strong>Session Date:</strong> ${escapeHtml(booking.date)}</p>
                        <p><strong>Session Time:</strong> ${escapeHtml(booking.slot)}</p>
                        <p><strong>Booking Status:</strong> Rejected</p>
                        <p><strong>Payment Status:</strong> Rejected</p>
                        <hr>
                        <p>Client has been notified via email. The slot is now released for other clients.</p>
                    `;
                    const notifyResult = await sendAdminBookingNotification({
                        subject: therapistRejectSubject,
                        htmlBody: therapistRejectHtml,
                        replyTo: booking.email
                    });
                    if (notifyResult.emailDelivered) {
                        booking.therapistConfirmationEmailSent = true;
                        therapistEmailStatus = '<p>Therapist / Admin has been notified of rejection.</p>';
                    }
                } catch (e) {
                    console.error('Failed to notify admin of rejection:', e);
                }
            } else if (booking.therapistConfirmationEmailSent) {
                therapistEmailStatus = '<p>Therapist has already been notified via email.</p>';
            }

            // --- 3. OVERALL SUCCESS CHECK ---
            if (action === 'approve') {
                sideEffectsSuccess = booking.confirmationEmailSent && booking.therapistConfirmationEmailSent && booking.calendarEventCreated;
            } else {
                sideEffectsSuccess = booking.confirmationEmailSent;
            }
        } else {
            customerEmailStatus = '<p style="color: #f57c00;">Warning: Google Relay URL/Secret not configured. Cannot send emails or create calendar events.</p>';
        }

        if (sideEffectsSuccess) {
            booking.approvalToken = null;
            booking.tokenExpiry = null;
        }
        if (action === 'approve' && (!booking.sessionStartTime || !booking.sessionEndTime) && booking.date && booking.slot) {
            const parsedTimes = parseSlotToTime(booking.date, booking.slot);
            if (parsedTimes) {
                const durMin = booking.durationMinutes || getServiceDurationMinutes(booking.service, booking.duration);
                booking.sessionStartTime = parsedTimes.startIST;
                booking.sessionEndTime = new Date(parsedTimes.startIST.getTime() + durMin * 60 * 1000);
                booking.durationMinutes = durMin;
            }
        }
        if (action === 'approve' && !booking.feedbackToken) {
            booking.feedbackToken = crypto.randomBytes(32).toString('hex');
        }
        await booking.save();

        const color = action === 'approve' ? '#2e7d32' : '#c62828';
        const msg = action === 'approve' ? 'Approved and Confirmed' : 'Rejected and Slot Released';
        
        let displayHtml = `
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Booking Moderation</title>
                <style>
                    body { background-color: #f4f7f6; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; margin: 0; padding: 20px; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
                    .card { background: #fff; max-width: 500px; width: 100%; padding: 30px; border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,0.08); text-align: center; box-sizing: border-box; }
                    h2 { color: ${color}; margin-top: 0; }
                    .status-box { text-align: left; margin-top: 20px; padding: 15px; background: #f9f9f9; border-radius: 5px; color: #444; line-height: 1.5; }
                    .warning-box { margin-top: 20px; padding: 15px; background: #fff3f3; border: 1px solid #ffcdd2; border-radius: 5px; text-align: left; }
                    a { color: #1a73e8; text-decoration: none; font-weight: bold; }
                    a:hover { text-decoration: underline; }
                </style>
            </head>
            <body>
            <div class="card">
                <h2>Booking ${msg}</h2>
                <div class="status-box">
                    ${customerEmailStatus}
                    ${calendarStatus}
                </div>
        `;
        
        if (!sideEffectsSuccess) {
            displayHtml += `
                <div class="warning-box">
                    <p style="color: #c62828; font-weight: bold; margin-top: 0;">Warning: Some operations failed.</p>
                    <p style="margin-bottom: 0; color: #444;">The booking status was updated to ${targetStatus}, but calendar or email operations did not complete successfully. You can refresh this page to retry.</p>
                </div>
            `;
        } else {
            displayHtml += `
                <div style="margin-top: 25px; color: #666;">
                    <p>All operations succeeded. You can safely close this window.</p>
                </div>
            `;
        }
        
        displayHtml += `</div></body></html>`;
        res.send(displayHtml);

    } catch (error) {
        console.error('Booking moderation POST error:', error);
        res.status(500).send('Server error processing moderation.');
    }

});

// ============================================================================
// SESSION FEEDBACK SYSTEM (Collection, Eligibility, Public Display, Admin)
// ============================================================================

const FEEDBACK_CATEGORIES = [
    {
        id: 'comfort_trust',
        title: 'A. Comfort & Trust',
        tags: [
            'I felt comfortable during the session.',
            'I felt heard and understood.',
            'I felt safe sharing my thoughts.',
            'The therapist was warm and welcoming.',
            'I was treated with respect.',
            'I felt free to express myself.'
        ]
    },
    {
        id: 'understanding_communication',
        title: 'B. Understanding & Communication',
        tags: [
            'My concerns were understood.',
            'The therapist listened patiently.',
            'The conversation was meaningful.',
            'The guidance was clear and helpful.',
            'I received thoughtful suggestions.',
            'I felt encouraged to express myself.'
        ]
    },
    {
        id: 'session_experience',
        title: 'C. Session Experience',
        tags: [
            'The session was engaging.',
            'The session was well structured.',
            'The environment felt comfortable.',
            'The session met my expectations.',
            'The time was used effectively.',
            'The overall experience was positive.'
        ]
    },
    {
        id: 'personal_growth',
        title: 'D. Personal Growth & Support',
        tags: [
            'I gained a better understanding of myself.',
            'I learned a new perspective.',
            'I feel encouraged to work on myself.',
            'I gained useful coping strategies.',
            'I feel more confident moving forward.',
            'The session helped me reflect positively.'
        ]
    },
    {
        id: 'overall_satisfaction',
        title: 'E. Overall Satisfaction',
        tags: [
            'I would recommend this service.',
            'I would consider booking another session.',
            'I appreciated the personalised approach.',
            'I appreciated the patience and kindness.',
            'I found the session valuable.',
            'Overall, I am satisfied with my experience.'
        ]
    }
];

const ALLOWED_FEEDBACK_TAGS = new Set(FEEDBACK_CATEGORIES.flatMap(cat => cat.tags));

const FeedbackSchema = new mongoose.Schema({
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
    customerName: { type: String, required: true, trim: true },
    serviceName: { type: String, required: true, trim: true },
    serviceDuration: { type: String, default: '' },
    rating: { type: Number, required: true, min: 1, max: 5 },
    selectedTags: [{ type: String }],
    writtenFeedback: { type: String, default: '', maxlength: 2000 },
    otherFeedback: { type: String, default: '', maxlength: 1000 },
    publicConsent: { type: Boolean, default: false },
    displayNameConsent: { type: Boolean, default: false },
    moderationStatus: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
    approvalToken: { type: String, default: null },
    tokenExpiry: { type: Date, default: null },
    submittedAt: { type: Date, default: Date.now },
    approvedAt: { type: Date, default: null },
    rejectedAt: { type: Date, default: null },
    updatedAt: { type: Date, default: Date.now },
    // Notification tracking
    adminNotificationSent: { type: Boolean, default: false },
    adminNotificationError: { type: String, default: null },
    notificationProviderUsed: { type: String, default: null },
    notificationRecipients: [{ type: String }],
    notificationAttempts: { type: Number, default: 0 },
    lastNotificationAttemptAt: { type: Date, default: null }
});
FeedbackSchema.index({ moderationStatus: 1, submittedAt: -1 });
FeedbackSchema.index({ moderationStatus: 1, publicConsent: 1, approvedAt: -1 });
const Feedback = mongoose.model('Feedback', FeedbackSchema);

function safeCompareStrings(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function getAdminSigningKey() {
    const key = process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD || process.env.GOOGLE_RELAY_SECRET || process.env.MONGODB_URI;
    if (key) return String(key);
    if (process.env.NODE_ENV === 'test') return 'test-admin-hmac-key-only';
    return null;
}

function createAdminPortalToken(expiresInMs = 12 * 60 * 60 * 1000) {
    const key = getAdminSigningKey();
    if (!key) return null;
    const payload = {
        scope: 'admin_portal',
        exp: Date.now() + expiresInMs,
        nonce: crypto.randomBytes(8).toString('hex')
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigHex = crypto.createHmac('sha256', key).update(payloadB64).digest('hex');
    return `${payloadB64}.${sigHex}`;
}

function verifyAdminPortalToken(token) {
    if (!token || typeof token !== 'string') return false;
    const key = getAdminSigningKey();
    if (!key) return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [payloadB64, sigHex] = parts;
    const expectedSig = crypto.createHmac('sha256', key).update(payloadB64).digest('hex');
    if (!safeCompareStrings(sigHex, expectedSig)) return false;
    try {
        const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
        if (!payload || payload.scope !== 'admin_portal' || typeof payload.exp !== 'number') return false;
        return Date.now() < payload.exp;
    } catch (e) {
        return false;
    }
}

function getConfiguredAdminPasscodes() {
    return [
        process.env.ADMIN_PASSWORD,
        process.env.ADMIN_SECRET,
        process.env.GOOGLE_RELAY_SECRET
    ].filter(v => typeof v === 'string' && v.trim().length > 0).map(v => v.trim());
}

function isAuthorizedAdminRequest(req) {
    const authHeader = req.headers['authorization'] || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerToken = (req.headers['x-admin-token'] || bearerToken || req.query.adminToken || '').toString().trim();

    if (headerToken && verifyAdminPortalToken(headerToken)) {
        return true;
    }

    const headerSecret = (req.headers['x-admin-secret'] || '').toString().trim();
    if (headerSecret) {
        const passcodes = getConfiguredAdminPasscodes();
        for (const p of passcodes) {
            if (safeCompareStrings(headerSecret, p)) return true;
        }
    }
    return false;
}

function computeBookingSessionTimes(booking) {
    if (!booking || !booking.date || !booking.slot) return null;
    const parsed = parseSlotToTime(booking.date, booking.slot);
    if (!parsed) return null;

    const catalogService = getBackendServiceData(booking.service || booking.serviceKey);
    const durationMinutes = booking.durationMinutes
        || (catalogService ? catalogService.durationMinutes : null)
        || getServiceDurationMinutes(booking.service, booking.duration);

    const sessionStartTime = booking.sessionStartTime ? new Date(booking.sessionStartTime) : parsed.startIST;
    const sessionEndTime = booking.sessionEndTime
        ? new Date(booking.sessionEndTime)
        : new Date(sessionStartTime.getTime() + durationMinutes * 60 * 1000);

    if (isNaN(sessionStartTime.getTime()) || isNaN(sessionEndTime.getTime())) return null;

    return {
        sessionStartTime,
        sessionEndTime,
        durationMinutes
    };
}

async function evaluateBookingFeedbackEligibility(booking, nowMs = Date.now()) {
    if (!booking) {
        return { eligible: false, shouldRemoveFromClient: true, reason: 'not_found' };
    }

    if (booking.status === 'rejected' || booking.status === 'cancelled') {
        return { eligible: false, shouldRemoveFromClient: true, reason: 'booking_rejected' };
    }

    if (booking.paymentStatus === 'rejected') {
        return { eligible: false, shouldRemoveFromClient: true, reason: 'payment_rejected' };
    }

    if (booking.feedbackSubmitted) {
        return { eligible: false, alreadySubmitted: true, shouldRemoveFromClient: true, reason: 'already_submitted' };
    }

    // Check Feedback collection directly for absolute persistence accuracy
    try {
        const existingFeedback = await Feedback.findOne({ bookingId: booking._id });
        if (existingFeedback) {
            return { eligible: false, alreadySubmitted: true, shouldRemoveFromClient: true, reason: 'already_submitted' };
        }
    } catch (dbErr) {
        console.warn('Warning checking existing feedback during eligibility check:', dbErr.message);
    }

    if (booking.status !== 'approved') {
        return { eligible: false, shouldRemoveFromClient: false, reason: 'booking_pending' };
    }

    if (booking.paymentStatus !== 'paid') {
        return { eligible: false, shouldRemoveFromClient: false, reason: 'payment_not_verified' };
    }

    const times = computeBookingSessionTimes(booking);
    if (!times) {
        return { eligible: false, shouldRemoveFromClient: true, reason: 'invalid_session' };
    }

    const { sessionStartTime, sessionEndTime, durationMinutes } = times;
    const endMs = sessionEndTime.getTime();

    if (nowMs < endMs) {
        return {
            eligible: false,
            waitingForSessionEnd: true,
            shouldRemoveFromClient: false,
            bookingId: booking._id.toString(),
            serviceName: booking.service,
            durationMinutes,
            sessionStartTime: sessionStartTime.toISOString(),
            sessionEndTime: sessionEndTime.toISOString(),
            msUntilEnd: endMs - nowMs,
            reason: 'before_session_end'
        };
    }

    return {
        eligible: true,
        shouldRemoveFromClient: false,
        bookingId: booking._id.toString(),
        customerName: booking.name,
        serviceName: booking.service,
        serviceDuration: booking.duration || `${durationMinutes} min`,
        durationMinutes,
        sessionDate: booking.date,
        sessionSlot: booking.slot,
        sessionStartTime: sessionStartTime.toISOString(),
        sessionEndTime: sessionEndTime.toISOString()
    };
}

async function sendFeedbackNotification(feedback, { isRetry = false } = {}) {
    if (!feedback) {
        return { emailDelivered: false, deliveryError: 'No feedback record provided' };
    }

    if (feedback.adminNotificationSent && !isRetry) {
        return {
            emailDelivered: true,
            alreadyDelivered: true,
            providerUsed: feedback.notificationProviderUsed,
            recipients: feedback.notificationRecipients
        };
    }

    const { recipientsCsv, recipientList } = getAdminEmailRecipients({ purpose: 'feedback' });
    if (!recipientsCsv || recipientList.length === 0) {
        const err = 'No valid admin recipients resolved for feedback notification.';
        feedback.notificationAttempts = (feedback.notificationAttempts || 0) + 1;
        feedback.lastNotificationAttemptAt = new Date();
        feedback.adminNotificationError = err;
        await feedback.save().catch(() => {});
        return { emailDelivered: false, deliveryError: err };
    }

    const frontendBase = process.env.FRONTEND_URL || 'https://ashasuhasini.com';
    const approveLink = `${frontendBase}/review-management.html?type=feedback&id=${feedback._id}&token=${feedback.approvalToken}&action=approve`;
    const rejectLink = `${frontendBase}/review-management.html?type=feedback&id=${feedback._id}&token=${feedback.approvalToken}&action=reject`;
    const portalToken = createAdminPortalToken(7 * 24 * 60 * 60 * 1000);
    const dashboardLink = portalToken
        ? `${frontendBase}/review-management.html?view=feedback&portalToken=${encodeURIComponent(portalToken)}`
        : `${frontendBase}/review-management.html?view=feedback`;

    const formattedDate = feedback.submittedAt
        ? new Date(feedback.submittedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
        : new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

    const tagsHtml = (feedback.selectedTags && feedback.selectedTags.length > 0)
        ? `<ul style="margin: 6px 0; padding-left: 18px; color: #1e293b;">${feedback.selectedTags.map(t => `<li style="margin-bottom:4px;">${escapeHtml(t)}</li>`).join('')}</ul>`
        : '<span style="color:#64748b; font-style:italic;">No quick tags selected</span>';

    const consentLabel = feedback.publicConsent
        ? (feedback.displayNameConsent ? 'Yes — Public Display with Customer Name' : 'Yes — Public Display (Anonymous)')
        : 'No — Keep Private (Internal Only)';

    const subject = `NEW SESSION FEEDBACK (${feedback.rating}★): ${feedback.serviceName} - Asha Suhasini Mental Wellness`;
    const htmlBody = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 620px; margin: 0 auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 8px; background-color: #ffffff;">
            <div style="border-bottom: 2px solid #82a89d; padding-bottom: 16px; margin-bottom: 20px;">
                <h2 style="color: #2c4a3e; margin: 0; font-size: 22px;">New Session Feedback Submitted</h2>
                <p style="color: #666; margin: 4px 0 0 0; font-size: 14px;">A client submitted post-session feedback. Moderation is required before any public display.</p>
            </div>

            <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 14px;">
                <tr>
                    <td style="padding: 8px 0; color: #555; width: 165px; font-weight: 600;">Customer Name:</td>
                    <td style="padding: 8px 0; color: #111; font-weight: 600;">${escapeHtml(feedback.customerName)}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Service:</td>
                    <td style="padding: 8px 0; color: #111;">${escapeHtml(feedback.serviceName)}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Experience Rating:</td>
                    <td style="padding: 8px 0; color: #f59e0b; font-weight: bold; font-size: 16px;">${'★'.repeat(feedback.rating)}${'☆'.repeat(5 - feedback.rating)} (${feedback.rating} / 5)</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Public Display Consent:</td>
                    <td style="padding: 8px 0; color: #111; font-weight: 600;">${escapeHtml(consentLabel)}</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Submitted At:</td>
                    <td style="padding: 8px 0; color: #111;">${escapeHtml(formattedDate)} (IST)</td>
                </tr>
                <tr>
                    <td style="padding: 8px 0; color: #555; font-weight: 600;">Moderation Status:</td>
                    <td style="padding: 8px 0;"><span style="display:inline-block; padding:3px 8px; background:#fef3c7; color:#92400e; border-radius:4px; font-weight:600; font-size:12px;">${escapeHtml(feedback.moderationStatus)}</span></td>
                </tr>
            </table>

            <div style="margin-bottom: 16px; background: #f8fafc; padding: 14px; border-radius: 6px; border: 1px solid #e2e8f0;">
                <p style="margin: 0 0 6px 0; color: #334155; font-weight: 600;">Selected Feedback Statements:</p>
                ${tagsHtml}
            </div>

            ${feedback.writtenFeedback ? `
            <div style="margin-bottom: 16px;">
                <p style="color: #555; font-weight: 600; margin: 0 0 6px 0;">Written Feedback:</p>
                <blockquote style="margin: 0; padding: 14px; background-color: #f7faf9; border-left: 4px solid #82a89d; border-radius: 4px; color: #222; font-size: 14px; line-height: 1.6; white-space: pre-wrap;">"${escapeHtml(feedback.writtenFeedback)}"</blockquote>
            </div>` : ''}

            ${feedback.otherFeedback ? `
            <div style="margin-bottom: 16px;">
                <p style="color: #555; font-weight: 600; margin: 0 0 6px 0;">Other Comments:</p>
                <blockquote style="margin: 0; padding: 14px; background-color: #fdfcf9; border-left: 4px solid #c5a66a; border-radius: 4px; color: #222; font-size: 14px; line-height: 1.6; white-space: pre-wrap;">${escapeHtml(feedback.otherFeedback)}</blockquote>
            </div>` : ''}

            <div style="border-top: 1px solid #e0e0e0; padding-top: 20px; text-align: center;">
                <p style="color: #475569; font-size: 14px; margin: 0 0 14px 0;">Moderate this session feedback:</p>
                <div style="margin-bottom: 12px;">
                    <a href="${approveLink}" style="display: inline-block; padding: 11px 22px; background-color: #15803d; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; margin: 4px;">APPROVE FEEDBACK</a>
                    <a href="${rejectLink}" style="display: inline-block; padding: 11px 22px; background-color: #b91c1c; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; margin: 4px;">REJECT FEEDBACK</a>
                </div>
                <div>
                    <a href="${dashboardLink}" style="display: inline-block; padding: 10px 20px; background-color: #2c4a3e; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 13px;">Open Feedback Management Portal</a>
                </div>
            </div>
        </div>
    `;

    let emailDelivered = false;
    let deliveryError = null;
    let providerUsed = null;

    // 1. Primary: GAS Relay
    const relayUrl = process.env.GOOGLE_REVIEW_RELAY_URL;
    const relaySecret = process.env.GOOGLE_RELAY_SECRET;
    if (relayUrl && relaySecret) {
        try {
            let relayResponse = await fetch(relayUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(12000),
                body: JSON.stringify({
                    secret: relaySecret,
                    to: recipientsCsv,
                    subject,
                    htmlBody
                }),
                redirect: 'manual'
            });
            if (relayResponse.status === 302 || relayResponse.status === 303) {
                const location = relayResponse.headers.get('location');
                if (location) relayResponse = await fetch(location, { method: 'GET' });
            }
            if (relayResponse.ok) {
                const relayData = await relayResponse.json().catch(() => ({}));
                if (relayData.success && relayData.emailSent !== false) {
                    emailDelivered = true;
                    providerUsed = 'gas-relay';
                    deliveryError = null;
                } else {
                    deliveryError = relayData.error || relayData.emailError || 'Relay reported email failure';
                    checkAndLogMailboxQuotaWarning(deliveryError);
                }
            } else {
                deliveryError = `Google Relay HTTP ${relayResponse.status}`;
            }
        } catch (gasErr) {
            deliveryError = `Google Relay network error: ${gasErr.message}`;
        }
    } else {
        deliveryError = 'Google Relay URL or Secret is not configured in environment.';
    }

    // 2. Secondary fallback: Resend
    if (!emailDelivered && process.env.RESEND_API_KEY) {
        try {
            const resend = new Resend(process.env.RESEND_API_KEY);
            const resendResult = await resend.emails.send({
                from: process.env.RESEND_FROM || 'feedback@ashasuhasini.com',
                to: recipientList,
                subject,
                html: htmlBody
            });
            if (resendResult && !resendResult.error) {
                emailDelivered = true;
                providerUsed = 'resend';
                deliveryError = null;
            } else {
                deliveryError = resendResult.error ? JSON.stringify(resendResult.error) : 'Resend error';
            }
        } catch (resendErr) {
            deliveryError = `Resend exception: ${resendErr.message}`;
        }
    }

    // 3. Tertiary fallback: Nodemailer SMTP
    if (!emailDelivered && process.env.SMTP_USER && process.env.SMTP_PASS) {
        try {
            const transporter = nodemailer.createTransport({
                service: 'gmail',
                auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
            });
            await transporter.sendMail({
                from: process.env.SMTP_USER,
                to: recipientsCsv,
                subject,
                html: htmlBody
            });
            emailDelivered = true;
            providerUsed = 'smtp';
            deliveryError = null;
        } catch (smtpErr) {
            deliveryError = `SMTP exception: ${smtpErr.message}`;
        }
    }

    feedback.notificationAttempts = (feedback.notificationAttempts || 0) + 1;
    feedback.lastNotificationAttemptAt = new Date();
    feedback.notificationRecipients = recipientList;

    if (emailDelivered) {
        feedback.adminNotificationSent = true;
        feedback.adminNotificationError = null;
        feedback.notificationProviderUsed = providerUsed;
    } else {
        feedback.adminNotificationError = deliveryError ? String(deliveryError).slice(0, 500) : 'Notification delivery failed';
        console.error(`[FEEDBACK NOTIFICATION] Failed for feedback ${feedback._id}: ${deliveryError}`);
    }

    try {
        await feedback.save();
    } catch (saveErr) {
        console.error('Failed to persist feedback notification state:', saveErr);
    }

    return { emailDelivered, deliveryError, providerUsed };
}

// Admin Authentication Endpoints
app.post('/api/admin/login', (req, res) => {
    const passcode = req.body && req.body.passcode ? String(req.body.passcode).trim() : '';
    const configuredPasscodes = getConfiguredAdminPasscodes();

    if (configuredPasscodes.length === 0) {
        return res.status(503).json({ error: 'Admin portal authentication is not configured on the server.' });
    }

    if (!passcode) {
        return res.status(400).json({ error: 'Admin passcode is required.' });
    }

    const matched = configuredPasscodes.some(p => safeCompareStrings(passcode, p));
    if (!matched) {
        return res.status(401).json({ error: 'Invalid admin credentials.' });
    }

    const token = createAdminPortalToken(12 * 60 * 60 * 1000);
    return res.json({
        success: true,
        token,
        expiresInHours: 12
    });
});

app.get('/api/admin/session', (req, res) => {
    if (!isAuthorizedAdminRequest(req)) {
        return res.status(401).json({ authenticated: false, error: 'Unauthorized' });
    }
    return res.json({ authenticated: true });
});

// Customer Eligibility Check (GET single or POST batch)
async function handleEligibilityLookup(items) {
    const results = [];
    const nowMs = Date.now();
    const safeItems = Array.isArray(items) ? items.slice(0, 20) : [];

    for (const item of safeItems) {
        const bookingId = item && item.bookingId ? String(item.bookingId).trim() : '';
        const token = item && item.token ? String(item.token).trim() : '';

        if (!bookingId || !token || !mongoose.Types.ObjectId.isValid(bookingId)) {
            results.push({ bookingId, eligible: false, shouldRemoveFromClient: true, reason: 'invalid_credentials' });
            continue;
        }

        const booking = await Booking.findById(bookingId);
        if (!booking) {
            results.push({ bookingId, eligible: false, shouldRemoveFromClient: true, reason: 'not_found' });
            continue;
        }

        // Security: Never authorize feedback using only a booking ID
        if (!booking.feedbackToken || !safeCompareStrings(booking.feedbackToken, token)) {
            results.push({ bookingId, eligible: false, shouldRemoveFromClient: true, reason: 'unauthorized' });
            continue;
        }

        const evalResult = await evaluateBookingFeedbackEligibility(booking, nowMs);
        results.push(evalResult);
    }
    return results;
}

app.get('/api/feedback/eligibility', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const { bookingId, token } = req.query;
    if (!bookingId || !token) {
        return res.status(400).json({ error: 'bookingId and token are required.' });
    }
    try {
        const [result] = await handleEligibilityLookup([{ bookingId, token }]);
        if (result && result.reason === 'unauthorized') {
            return res.status(403).json({ eligible: false, error: 'Invalid feedback authorization token.' });
        }
        return res.json(result || { eligible: false });
    } catch (error) {
        console.error('Feedback eligibility GET error:', error);
        return res.status(500).json({ error: 'Server error checking feedback eligibility.' });
    }
});

app.post('/api/feedback/eligibility', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const body = req.body || {};
    const items = Array.isArray(body.items)
        ? body.items
        : (body.bookingId && body.token ? [{ bookingId: body.bookingId, token: body.token }] : []);

    if (items.length === 0) {
        return res.json({ results: [] });
    }

    try {
        const results = await handleEligibilityLookup(items);
        return res.json({ results });
    } catch (error) {
        console.error('Feedback eligibility POST error:', error);
        return res.status(500).json({ error: 'Server error checking feedback eligibility.' });
    }
});

// Submit Customer Session Feedback
app.post('/api/feedback', async (req, res) => {
    const body = req.body || {};
    const bookingId = body.bookingId ? String(body.bookingId).trim() : '';
    const token = body.token ? String(body.token).trim() : '';

    if (!bookingId || !token) {
        return res.status(400).json({ error: 'Booking reference and authorization token are required.' });
    }

    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
        return res.status(400).json({ error: 'Invalid booking reference format.' });
    }

    const numRating = parseInt(body.rating, 10);
    if (isNaN(numRating) || numRating < 1 || numRating > 5) {
        return res.status(400).json({ error: 'Overall experience rating (1 to 5 stars) is required.' });
    }

    // Validate selectedTags strictly against authoritative 30 tags
    let cleanTags = [];
    if (body.selectedTags !== undefined) {
        if (!Array.isArray(body.selectedTags)) {
            return res.status(400).json({ error: 'selectedTags must be an array.' });
        }
        const seen = new Set();
        for (const tag of body.selectedTags) {
            const trimmedTag = String(tag || '').trim();
            if (!trimmedTag) continue;
            if (!ALLOWED_FEEDBACK_TAGS.has(trimmedTag)) {
                return res.status(400).json({ error: `Invalid feedback tag provided: ${trimmedTag}` });
            }
            if (!seen.has(trimmedTag)) {
                seen.add(trimmedTag);
                cleanTags.push(trimmedTag);
            }
        }
    }

    const cleanWritten = body.writtenFeedback ? String(body.writtenFeedback).trim() : '';
    const cleanOther = body.otherFeedback ? String(body.otherFeedback).trim() : '';

    if (cleanWritten.length > 2000) {
        return res.status(400).json({ error: 'Written feedback exceeds the maximum length of 2000 characters.' });
    }
    if (cleanOther.length > 1000) {
        return res.status(400).json({ error: 'Other feedback exceeds the maximum length of 1000 characters.' });
    }

    const publicConsent = body.publicConsent === true || body.publicConsent === 'true';
    const displayNameConsent = publicConsent && (body.displayNameConsent === true || body.displayNameConsent === 'true');

    try {
        const booking = await Booking.findById(bookingId);
        if (!booking) {
            return res.status(404).json({ error: 'Booking not found.' });
        }

        // Strictly verify booking-specific feedbackToken
        if (!booking.feedbackToken || !safeCompareStrings(booking.feedbackToken, token)) {
            return res.status(403).json({ error: 'Unauthorized feedback submission.' });
        }

        const evalResult = await evaluateBookingFeedbackEligibility(booking, Date.now());
        if (evalResult.alreadySubmitted) {
            return res.status(409).json({ error: 'Feedback has already been submitted for this session.', alreadySubmitted: true });
        }
        if (!evalResult.eligible) {
            const reasonMsg = evalResult.waitingForSessionEnd
                ? 'Feedback becomes available after your scheduled session ends.'
                : 'This booking is not eligible for session feedback.';
            return res.status(403).json({ error: reasonMsg, reason: evalResult.reason });
        }

        // Authoritative backend fields — never trust client-supplied names/service/status
        const approvalToken = crypto.randomBytes(32).toString('hex');
        const newFeedback = new Feedback({
            bookingId: booking._id,
            customerName: booking.name || 'Client',
            serviceName: booking.service || 'Mental Wellness Session',
            serviceDuration: booking.duration || `${evalResult.durationMinutes} min`,
            rating: numRating,
            selectedTags: cleanTags,
            writtenFeedback: cleanWritten,
            otherFeedback: cleanOther,
            publicConsent,
            displayNameConsent,
            moderationStatus: 'Pending',
            approvalToken,
            tokenExpiry: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
            submittedAt: new Date(),
            updatedAt: new Date()
        });

        try {
            await newFeedback.save();
        } catch (saveErr) {
            if (saveErr && saveErr.code === 11000) {
                return res.status(409).json({ error: 'Feedback has already been submitted for this session.', alreadySubmitted: true });
            }
            throw saveErr;
        }

        booking.feedbackSubmitted = true;
        booking.feedbackSubmittedAt = new Date();
        await booking.save().catch(e => console.error('Non-fatal error flagging booking feedbackSubmitted:', e));

        // Non-blocking admin email notification (NEVER email customer)
        try {
            await sendFeedbackNotification(newFeedback);
        } catch (emailErr) {
            console.error('Non-blocking error sending admin feedback notification:', emailErr);
        }

        return res.status(201).json({
            success: true,
            message: 'Thank you for sharing your session feedback. It has been submitted for review.',
            moderationStatus: newFeedback.moderationStatus
        });
    } catch (error) {
        console.error('Feedback submission error:', error);
        return res.status(500).json({ error: 'Failed to save session feedback. Please try again.' });
    }
});

// Public Client Session Feedback Display (Strict Privacy & Consent Filtering)
app.get('/api/feedback/public', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        let page = parseInt(req.query.page, 10) || 1;
        let limit = parseInt(req.query.limit, 10) || 6;
        if (page < 1) page = 1;
        if (limit < 1) limit = 6;
        if (limit > 20) limit = 20;
        const skip = (page - 1) * limit;

        const queryFilter = { moderationStatus: 'Approved', publicConsent: true };

        const [records, total] = await Promise.all([
            Feedback.find(queryFilter)
                .sort({ approvedAt: -1, submittedAt: -1 })
                .skip(skip)
                .limit(limit)
                .select('customerName displayNameConsent serviceName serviceDuration rating selectedTags writtenFeedback otherFeedback approvedAt submittedAt'),
            Feedback.countDocuments(queryFilter)
        ]);

        // Transform safely: strip customerName unless displayNameConsent === true, never expose bookingId or PII
        const safeFeedback = records.map(doc => ({
            id: doc._id ? doc._id.toString() : undefined,
            displayName: doc.displayNameConsent === true && doc.customerName ? doc.customerName : 'Anonymous Client',
            isAnonymous: doc.displayNameConsent !== true,
            serviceName: doc.serviceName,
            serviceDuration: doc.serviceDuration,
            rating: doc.rating,
            selectedTags: Array.isArray(doc.selectedTags) ? doc.selectedTags : [],
            writtenFeedback: doc.writtenFeedback || '',
            otherFeedback: doc.otherFeedback || '',
            approvedAt: doc.approvedAt || doc.submittedAt
        }));

        const totalPages = Math.ceil(total / limit);

        return res.json({
            feedback: safeFeedback,
            pagination: {
                page,
                limit,
                total,
                totalPages,
                hasNextPage: page < totalPages,
                hasPreviousPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching public session feedback:', error);
        return res.status(500).json({ error: 'Failed to load client session feedback.' });
    }
});

// Per-record Email Moderation Inspection & Action (matching existing review-management flow)
app.get('/api/feedback/action', async (req, res) => {
    const { id, token, action, format } = req.query;
    const isJson = (req.headers.accept && req.headers.accept.includes('application/json')) || format === 'json';
    const frontendBase = process.env.FRONTEND_URL || 'https://ashasuhasini.com';

    if (!id || !token) {
        if (isJson) return res.status(400).json({ error: 'Missing required parameters: id and token.' });
        return res.status(400).send('Missing required parameters: id and token.');
    }
    if (!mongoose.Types.ObjectId.isValid(id)) {
        if (isJson) return res.status(400).json({ error: 'Invalid feedback ID format.' });
        return res.status(400).send('Invalid feedback ID format.');
    }

    try {
        const feedback = await Feedback.findById(id);
        if (!feedback) {
            if (isJson) return res.status(404).json({ error: 'Feedback submission not found.' });
            return res.status(404).send('Feedback submission not found.');
        }

        if (!isJson) {
            const redirectUrl = `${frontendBase}/review-management.html?type=feedback&id=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}${action ? `&action=${encodeURIComponent(action)}` : ''}`;
            return res.redirect(302, redirectUrl);
        }

        const safeFeedbackPayload = {
            id: feedback._id,
            customerName: feedback.customerName,
            serviceName: feedback.serviceName,
            serviceDuration: feedback.serviceDuration,
            rating: feedback.rating,
            selectedTags: feedback.selectedTags,
            writtenFeedback: feedback.writtenFeedback,
            otherFeedback: feedback.otherFeedback,
            publicConsent: feedback.publicConsent,
            displayNameConsent: feedback.displayNameConsent,
            moderationStatus: feedback.moderationStatus,
            submittedAt: feedback.submittedAt,
            approvedAt: feedback.approvedAt
        };

        if (feedback.moderationStatus === 'Approved') {
            return res.json({ status: 'already_approved', feedback: safeFeedbackPayload });
        }
        if (feedback.moderationStatus === 'Rejected') {
            return res.json({ status: 'already_rejected', feedback: safeFeedbackPayload });
        }

        if (!feedback.approvalToken || !safeCompareStrings(feedback.approvalToken, String(token))) {
            return res.status(403).json({ error: 'Invalid or expired secure token.' });
        }
        if (feedback.tokenExpiry && feedback.tokenExpiry < new Date()) {
            return res.status(403).json({ error: 'This feedback moderation link has expired.' });
        }

        return res.json({ status: 'pending', feedback: safeFeedbackPayload });
    } catch (error) {
        console.error('Feedback action GET error:', error);
        if (isJson) return res.status(500).json({ error: 'Server error loading feedback moderation.' });
        return res.status(500).send('Server error loading feedback moderation.');
    }
});

app.post('/api/feedback/action', async (req, res) => {
    const { id, token, action } = req.body || {};
    const adminAuthorized = isAuthorizedAdminRequest(req);

    if (!id || !action) {
        return res.status(400).json({ error: 'Feedback id and action are required.' });
    }
    if (action !== 'approve' && action !== 'reject') {
        return res.status(400).json({ error: 'Invalid action. Must be approve or reject.' });
    }
    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ error: 'Invalid feedback ID format.' });
    }

    try {
        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ error: 'Feedback submission not found.' });
        }

        if (feedback.moderationStatus === 'Approved') {
            if (action === 'approve') {
                return res.json({ success: true, alreadyHandled: true, moderationStatus: 'Approved', message: 'This feedback has already been approved.' });
            }
            return res.status(400).json({ error: 'This feedback has already been approved.' });
        }
        if (feedback.moderationStatus === 'Rejected') {
            if (action === 'reject') {
                return res.json({ success: true, alreadyHandled: true, moderationStatus: 'Rejected', message: 'This feedback has already been rejected.' });
            }
            return res.status(400).json({ error: 'This feedback has already been rejected.' });
        }

        if (!adminAuthorized) {
            if (!token || !feedback.approvalToken || !safeCompareStrings(feedback.approvalToken, String(token))) {
                return res.status(403).json({ error: 'Invalid or expired authorization token.' });
            }
            if (feedback.tokenExpiry && feedback.tokenExpiry < new Date()) {
                return res.status(403).json({ error: 'This moderation token has expired.' });
            }
        }

        const now = new Date();
        feedback.moderationStatus = action === 'approve' ? 'Approved' : 'Rejected';
        if (action === 'approve') {
            feedback.approvedAt = now;
        } else {
            feedback.rejectedAt = now;
        }
        feedback.updatedAt = now;
        feedback.approvalToken = null;
        feedback.tokenExpiry = null;
        await feedback.save();

        return res.json({
            success: true,
            moderationStatus: feedback.moderationStatus,
            approvedAt: feedback.approvedAt,
            message: action === 'approve' ? 'Session feedback approved successfully.' : 'Session feedback rejected and kept private.'
        });
    } catch (error) {
        console.error('Feedback action POST error:', error);
        return res.status(500).json({ error: 'Server error processing feedback moderation.' });
    }
});

// Admin Feedback Management Dashboard API (Protected by Admin Auth)
app.get('/api/admin/feedback', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!isAuthorizedAdminRequest(req)) {
        return res.status(401).json({ error: 'Unauthorized. Valid admin authentication is required.' });
    }

    const rawStatus = req.query.status ? String(req.query.status).trim() : 'All';
    const validStatuses = ['All', 'Pending', 'Approved', 'Rejected'];
    const statusFilter = validStatuses.find(s => s.toLowerCase() === rawStatus.toLowerCase()) || 'All';

    let page = parseInt(req.query.page, 10) || 1;
    let limit = parseInt(req.query.limit, 10) || 25;
    if (page < 1) page = 1;
    if (limit < 1) limit = 25;
    if (limit > 50) limit = 50;
    const skip = (page - 1) * limit;

    try {
        const query = statusFilter === 'All' ? {} : { moderationStatus: statusFilter };
        const [items, filteredTotal, allCount, pendingCount, approvedCount, rejectedCount] = await Promise.all([
            Feedback.find(query)
                .sort({ submittedAt: -1 })
                .skip(skip)
                .limit(limit),
            Feedback.countDocuments(query),
            Feedback.countDocuments({}),
            Feedback.countDocuments({ moderationStatus: 'Pending' }),
            Feedback.countDocuments({ moderationStatus: 'Approved' }),
            Feedback.countDocuments({ moderationStatus: 'Rejected' })
        ]);

        const safeItems = items.map(doc => ({
            id: doc._id.toString(),
            customerName: doc.customerName,
            serviceName: doc.serviceName,
            serviceDuration: doc.serviceDuration,
            rating: doc.rating,
            selectedTags: Array.isArray(doc.selectedTags) ? doc.selectedTags : [],
            writtenFeedback: doc.writtenFeedback || '',
            otherFeedback: doc.otherFeedback || '',
            publicConsent: Boolean(doc.publicConsent),
            displayNameConsent: Boolean(doc.displayNameConsent),
            moderationStatus: doc.moderationStatus,
            submittedAt: doc.submittedAt,
            approvedAt: doc.approvedAt,
            rejectedAt: doc.rejectedAt,
            updatedAt: doc.updatedAt
        }));

        return res.json({
            feedback: safeItems,
            counts: {
                All: allCount,
                Pending: pendingCount,
                Approved: approvedCount,
                Rejected: rejectedCount
            },
            pagination: {
                page,
                limit,
                total: filteredTotal,
                totalPages: Math.ceil(filteredTotal / limit)
            }
        });
    } catch (error) {
        console.error('Admin feedback list error:', error);
        return res.status(500).json({ error: 'Failed to load admin feedback records.' });
    }
});

app.post('/api/admin/feedback/:id/moderate', async (req, res) => {
    if (!isAuthorizedAdminRequest(req)) {
        return res.status(401).json({ error: 'Unauthorized. Valid admin authentication is required.' });
    }

    const { id } = req.params;
    const { action } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ error: 'Invalid feedback ID format.' });
    }
    if (action !== 'approve' && action !== 'reject') {
        return res.status(400).json({ error: 'Action must be "approve" or "reject".' });
    }

    try {
        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ error: 'Feedback record not found.' });
        }

        const now = new Date();
        feedback.moderationStatus = action === 'approve' ? 'Approved' : 'Rejected';
        if (action === 'approve') {
            feedback.approvedAt = now;
            feedback.rejectedAt = null;
        } else {
            feedback.rejectedAt = now;
        }
        feedback.updatedAt = now;
        feedback.approvalToken = null;
        feedback.tokenExpiry = null;
        await feedback.save();

        return res.json({
            success: true,
            feedback: {
                id: feedback._id.toString(),
                customerName: feedback.customerName,
                serviceName: feedback.serviceName,
                rating: feedback.rating,
                moderationStatus: feedback.moderationStatus,
                publicConsent: feedback.publicConsent,
                displayNameConsent: feedback.displayNameConsent,
                approvedAt: feedback.approvedAt,
                rejectedAt: feedback.rejectedAt,
                updatedAt: feedback.updatedAt
            }
        });
    } catch (error) {
        console.error('Admin feedback moderate error:', error);
        return res.status(500).json({ error: 'Failed to update feedback moderation status.' });
    }
});

// ============================================================================
// END SESSION FEEDBACK SYSTEM
// ============================================================================

app.get('/api/booked-slots', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { date, service, serviceKey } = req.query;
    if (!date) {
        return res.json({ booked: [], unavailableSlots: [], availableSlots: [], candidateSlots: [], bookings: [] });
    }

    const rawService = serviceKey || service;
    const requestedServiceData = getBackendServiceData(rawService);
    const requestedDurationMinutes = requestedServiceData
        ? (requestedServiceData.durationMinutes || getServiceDurationMinutes(requestedServiceData.name, requestedServiceData.duration))
        : (rawService ? getServiceDurationMinutes(rawService) : 60);

    const windowInfo = getApprovedSchedulingWindow(date);

    try {
        let bookings = [];
        if (mongoose.connection.readyState === 1 || process.env.NODE_ENV === 'test') {
            try {
                bookings = await Booking.find({ date, status: { $in: ['pending', 'approved'] } });
            } catch(dbErr) {
                console.warn('Booking.find warning in booked-slots:', dbErr.message);
                bookings = [];
            }
        }
        const bookedSlots = bookings.map(b => b.slot || b.time).filter(Boolean);

        // Build list of active intervals for this date
        const bookingIntervals = [];
        for (const b of bookings) {
            const slotVal = b.slot || b.time;
            const parsed = parseSlotToTime(b.date || date, slotVal);
            if (parsed) {
                const durMin = b.durationMinutes || getServiceDurationMinutes(b.service, b.duration);
                bookingIntervals.push({
                    slot: slotVal,
                    service: b.service,
                    duration: b.duration,
                    durationMinutes: durMin,
                    startMinutes: parsed.minutesFromMidnight,
                    endMinutes: parsed.minutesFromMidnight + durMin
                });
            }
        }

        const unavailableSlots = new Set();

        // Check which slots in the window conflict with existing bookings
        const candidateSlotsToCheck = (requestedDurationMinutes < 60)
            ? windowInfo.subSlots
            : windowInfo.hourlySlots;

        // Current IST time for filtering out past slots if date is today
        const now = new Date();
        const istOffset = 5.5 * 60 * 60 * 1000;
        const nowIst = new Date(now.getTime() + istOffset);
        const todayIstStr = `${nowIst.getUTCFullYear()}-${String(nowIst.getUTCMonth() + 1).padStart(2, '0')}-${String(nowIst.getUTCDate()).padStart(2, '0')}`;
        const currentIstMinutes = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes();

        for (const slotCandidate of candidateSlotsToCheck) {
            const parsedCandidate = parseSlotToTime(date, slotCandidate);
            if (!parsedCandidate) continue;
            const candStart = parsedCandidate.minutesFromMidnight;
            const candEnd = candStart + requestedDurationMinutes;

            // Check if slot exceeds window boundary
            if (candStart < windowInfo.windowStartMinutes || candEnd > windowInfo.windowEndMinutes) {
                unavailableSlots.add(slotCandidate);
                continue;
            }

            // Check if slot has already passed today in IST
            if (date === todayIstStr && candStart <= currentIstMinutes) {
                unavailableSlots.add(slotCandidate);
                continue;
            }

            // Check overlap with any active booking
            for (const bInt of bookingIntervals) {
                if (doIntervalsOverlap(candStart, candEnd, bInt.startMinutes, bInt.endMinutes)) {
                    unavailableSlots.add(slotCandidate);
                    break;
                }
            }
        }

        const availableSlots = candidateSlotsToCheck.filter(s => !unavailableSlots.has(s));

        return res.json({
            date,
            service: requestedServiceData ? requestedServiceData.name : null,
            durationMinutes: requestedDurationMinutes,
            candidateSlots: candidateSlotsToCheck,
            availableSlots: availableSlots,
            booked: Array.from(new Set([...bookedSlots, ...unavailableSlots])),
            bookedSlots: bookedSlots,
            unavailableSlots: Array.from(unavailableSlots),
            bookings: bookingIntervals
        });
    } catch (error) {
        console.error('Error fetching slots:', error);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

const PORT = process.env.PORT || 3000;

if (process.env.NODE_ENV !== 'test') {
    app.listen(PORT, () => {
        console.log(`Backend server running on port ${PORT}`);
    });
}

export {
    app,
    getAdminEmailRecipients,
    sanitizeAndValidateEmailList,
    sendReviewNotification,
    Review,
    Booking,
    Feedback,
    FEEDBACK_CATEGORIES,
    ALLOWED_FEEDBACK_TAGS,
    computeBookingSessionTimes,
    evaluateBookingFeedbackEligibility,
    sendFeedbackNotification,
    createAdminPortalToken,
    verifyAdminPortalToken,
    SERVICES_MAP,
    getBackendServiceData,
    getServiceDurationMinutes,
    parseSlotToTime,
    doIntervalsOverlap,
    getApprovedSchedulingWindow,
    isValidSlotForService,
    checkAndLogMailboxQuotaWarning
};
