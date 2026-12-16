import assert from 'assert';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const backendRequire = createRequire(path.resolve('backend/server.js'));
const mongoose = backendRequire('mongoose');

process.env.NODE_ENV = 'test';
process.env.ADMIN_SECRET = 'test-super-secret-admin-passcode';

const {
    app,
    Booking,
    Review,
    Feedback,
    FEEDBACK_CATEGORIES,
    ALLOWED_FEEDBACK_TAGS,
    computeBookingSessionTimes,
    evaluateBookingFeedbackEligibility,
    sendFeedbackNotification,
    createAdminPortalToken,
    verifyAdminPortalToken
} = await import('../backend/server.js');

console.log('=== STARTING COMPLETE SESSION FEEDBACK SYSTEM VERIFICATION ===\n');

// In-memory MongoDB stubs for Booking & Feedback when local MongoDB is disconnected
const inMemoryBookings = new Map();
const inMemoryFeedback = new Map();

function applyFeedbackQueryHelpers(list, query = {}) {
    return list.filter(doc => {
        if (query.bookingId && String(doc.bookingId) !== String(query.bookingId)) return false;
        if (query.moderationStatus && doc.moderationStatus !== query.moderationStatus) return false;
        if (typeof query.publicConsent === 'boolean' && doc.publicConsent !== query.publicConsent) return false;
        return true;
    });
}

if (mongoose.connection.readyState !== 1) {
    console.log('[TEST SETUP] Installing isolated in-memory model stubs for Booking & Feedback.');

    Booking.prototype.save = async function() {
        if (!this._id) this._id = new mongoose.Types.ObjectId();
        inMemoryBookings.set(this._id.toString(), this);
        return this;
    };
    Booking.findById = function(id) {
        return {
            exec: async () => inMemoryBookings.get(id ? id.toString() : '') || null,
            then: function(res, rej) { return this.exec().then(res, rej); }
        };
    };
    Booking.find = function(query = {}) {
        return {
            exec: async () => {
                const results = [];
                for (const doc of inMemoryBookings.values()) {
                    let ok = true;
                    if (query.date && doc.date !== query.date) ok = false;
                    if (query.status && query.status.$in && !query.status.$in.includes(doc.status)) ok = false;
                    if (ok) results.push(doc);
                }
                return results;
            },
            then: function(res, rej) { return this.exec().then(res, rej); }
        };
    };
    Booking.findOne = function(query = {}) {
        return {
            exec: async () => {
                for (const doc of inMemoryBookings.values()) {
                    if (query.utr && doc.utr !== query.utr) continue;
                    return doc;
                }
                return null;
            },
            then: function(res, rej) { return this.exec().then(res, rej); }
        };
    };

    Feedback.prototype.save = async function() {
        if (!this._id) this._id = new mongoose.Types.ObjectId();
        // Enforce unique bookingId constraint at DB level
        for (const [k, existing] of inMemoryFeedback.entries()) {
            if (k !== this._id.toString() && String(existing.bookingId) === String(this.bookingId)) {
                const dupErr = new Error('E11000 duplicate key error collection: feedbacks index: bookingId_1');
                dupErr.code = 11000;
                throw dupErr;
            }
        }
        inMemoryFeedback.set(this._id.toString(), this);
        return this;
    };
    Feedback.findOne = function(query = {}) {
        return {
            exec: async () => applyFeedbackQueryHelpers(Array.from(inMemoryFeedback.values()), query)[0] || null,
            then: function(res, rej) { return this.exec().then(res, rej); }
        };
    };
    Feedback.findById = function(id) {
        return {
            exec: async () => inMemoryFeedback.get(id ? id.toString() : '') || null,
            then: function(res, rej) { return this.exec().then(res, rej); }
        };
    };
    Feedback.countDocuments = async function(query = {}) {
        return applyFeedbackQueryHelpers(Array.from(inMemoryFeedback.values()), query).length;
    };
    Feedback.find = function(query = {}) {
        let sortField = 'submittedAt';
        let sortDir = -1;
        let skipCount = 0;
        let limitCount = 100;
        const chain = {
            sort(spec) {
                const keys = Object.keys(spec || {});
                if (keys.length > 0) {
                    sortField = keys[0];
                    sortDir = spec[sortField];
                }
                return chain;
            },
            skip(n) { skipCount = n; return chain; },
            limit(n) { limitCount = n; return chain; },
            select() { return chain; },
            exec: async () => {
                let items = applyFeedbackQueryHelpers(Array.from(inMemoryFeedback.values()), query);
                items.sort((a, b) => {
                    const va = a[sortField] ? new Date(a[sortField]).getTime() : 0;
                    const vb = b[sortField] ? new Date(b[sortField]).getTime() : 0;
                    return (va - vb) * sortDir;
                });
                return items.slice(skipCount, skipCount + limitCount);
            },
            then: function(res, rej) { return this.exec().then(res, rej); }
        };
        return chain;
    };

    Review.aggregate = async function() {
        return [{ totalRatings: 33, averageRating: 5, star1: 0, star2: 0, star3: 0, star4: 0, star5: 33 }];
    };
    Review.countDocuments = async function() {
        return 1;
    };
    Review.find = function() {
        const chain = {
            sort() { return chain; },
            skip() { return chain; },
            limit() { return chain; },
            select() { return chain; },
            exec: async () => [{ name: 'Verified Test Client', rating: 5, message: 'Sample preserved review.', city: 'Hyderabad', state: 'Telangana', country: 'India', createdAt: new Date() }],
            then: function(res, rej) { return this.exec().then(res, rej); }
        };
        return chain;
    };
}

function makeISTDateAndSlot(offsetMinutesFromNow) {
    const targetMs = Date.now() + offsetMinutesFromNow * 60 * 1000;
    const istOffset = 5.5 * 60 * 60 * 1000;
    const targetIst = new Date(targetMs + istOffset);
    const yyyy = targetIst.getUTCFullYear();
    const mm = String(targetIst.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(targetIst.getUTCDate()).padStart(2, '0');
    let h24 = targetIst.getUTCHours();
    const min = String(targetIst.getUTCMinutes()).padStart(2, '0');
    const ampm = h24 >= 12 ? 'PM' : 'AM';
    let h12 = h24 % 12;
    if (h12 === 0) h12 = 12;
    return {
        date: `${yyyy}-${mm}-${dd}`,
        slot: `${h12}:${min} ${ampm}`
    };
}

let apiServer;
let apiBaseUrl;

async function apiReq(method, pathUrl, headers = {}, body = null) {
    const res = await fetch(`${apiBaseUrl}${pathUrl}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...headers
        },
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch(e) {}
    return { status: res.status, headers: res.headers, body: json, raw: text };
}

async function runBackendTests() {
    await new Promise(resolve => {
        apiServer = app.listen(0, '127.0.0.1', () => {
            apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
            console.log(`[TEST SERVER] Backend listening on ${apiBaseUrl}\n`);
            resolve();
        });
    });

    try {
        // ------------------------------------------------------------------
        // TEST 1: All 30 Feedback Tags across 5 Categories
        // ------------------------------------------------------------------
        assert.strictEqual(FEEDBACK_CATEGORIES.length, 5, 'Must have exactly 5 feedback categories');
        assert.strictEqual(ALLOWED_FEEDBACK_TAGS.size, 30, 'Must have exactly 30 unique quick feedback tags');
        console.log('✔ [Req 7] Verified 5 feedback categories and all 30 quick feedback tags');

        // ------------------------------------------------------------------
        // TEST 2: Eligibility Rules (Approved + Paid + Past Session End)
        // ------------------------------------------------------------------
        inMemoryBookings.clear();
        inMemoryFeedback.clear();

        // Ended 15 minutes ago -> 30 min session started 45 minutes ago
        const past30 = makeISTDateAndSlot(-45);
        const past60 = makeISTDateAndSlot(-75); // 60 min session ended 15m ago
        const past20 = makeISTDateAndSlot(-30); // 20 min consultation ended 10m ago
        const ongoing30 = makeISTDateAndSlot(-10); // 30 min session ends in +20m

        const eligibleBooking = new Booking({
            name: 'Ananya Sharma',
            email: 'ananya@example.com',
            date: past30.date,
            slot: past30.slot,
            service: 'Student Counselling / Therapy',
            duration: '30 min',
            durationMinutes: 30,
            status: 'approved',
            paymentStatus: 'paid',
            feedbackToken: 'tok-eligible-1'
        });
        await eligibleBooking.save();

        // Check 20m consultation & 60m individual duration calculations
        const consultationBooking = new Booking({
            name: 'Vikram Rao',
            email: 'vikram@example.com',
            date: past20.date,
            slot: past20.slot,
            service: 'Consultation',
            duration: '15–20 min',
            durationMinutes: 20,
            status: 'approved',
            paymentStatus: 'paid',
            feedbackToken: 'tok-consult-20'
        });
        await consultationBooking.save();
        const consultTimes = computeBookingSessionTimes(consultationBooking);
        assert.strictEqual(consultTimes.sessionEndTime.getTime() - consultTimes.sessionStartTime.getTime(), 20 * 60000);

        const pendingPaymentBooking = new Booking({
            name: 'Pending Pay Client',
            email: 'pending@example.com',
            date: past60.date,
            slot: past60.slot,
            service: 'Individual Therapy / Counselling',
            duration: '45–60 min',
            durationMinutes: 60,
            status: 'approved',
            paymentStatus: 'pending_verification',
            feedbackToken: 'tok-pending-pay'
        });
        await pendingPaymentBooking.save();

        const rejectedBooking = new Booking({
            name: 'Rejected Client',
            email: 'rejected@example.com',
            date: past60.date,
            slot: past60.slot,
            service: 'Individual Therapy / Counselling',
            duration: '45–60 min',
            durationMinutes: 60,
            status: 'rejected',
            paymentStatus: 'rejected',
            feedbackToken: 'tok-rejected'
        });
        await rejectedBooking.save();

        const beforeEndBooking = new Booking({
            name: 'Ongoing Session Client',
            email: 'ongoing@example.com',
            date: ongoing30.date,
            slot: ongoing30.slot,
            service: 'Student Counselling / Therapy',
            duration: '30 min',
            durationMinutes: 30,
            status: 'approved',
            paymentStatus: 'paid',
            feedbackToken: 'tok-before-end'
        });
        await beforeEndBooking.save();

        const eligRes = await apiReq('POST', '/api/feedback/eligibility', {}, {
            items: [
                { bookingId: eligibleBooking._id.toString(), token: 'tok-eligible-1' },
                { bookingId: pendingPaymentBooking._id.toString(), token: 'tok-pending-pay' },
                { bookingId: rejectedBooking._id.toString(), token: 'tok-rejected' },
                { bookingId: beforeEndBooking._id.toString(), token: 'tok-before-end' },
                // Security test: valid bookingId with WRONG token
                { bookingId: eligibleBooking._id.toString(), token: 'wrong-token' }
            ]
        });
        assert.strictEqual(eligRes.status, 200);
        const results = eligRes.body.results;
        assert.strictEqual(results[0].eligible, true, 'Approved + paid past-end booking MUST be eligible');
        assert.strictEqual(results[0].customerName, 'Ananya Sharma');
        assert.strictEqual(results[1].eligible, false, 'Pending-payment booking MUST NOT be eligible');
        assert.strictEqual(results[2].eligible, false, 'Rejected booking MUST NOT be eligible');
        assert.strictEqual(results[2].shouldRemoveFromClient, true);
        assert.strictEqual(results[3].eligible, false, 'Booking BEFORE session end MUST NOT be eligible');
        assert.strictEqual(results[3].waitingForSessionEnd, true);
        assert(results[3].msUntilEnd > 0, 'msUntilEnd should be positive before session end');
        assert.strictEqual(results[4].eligible, false, 'Wrong token MUST be rejected');
        console.log('✔ [Req 1,2,3,4,22] Verified eligibility rules, persisted IST session end calculation, and token authorization');

        // ------------------------------------------------------------------
        // TEST 3: Submission Validation, Authoritative Prefill & Email Failure Safety
        // ------------------------------------------------------------------
        // Attempt submission before session end -> 403
        const earlySubmit = await apiReq('POST', '/api/feedback', {}, {
            bookingId: beforeEndBooking._id.toString(),
            token: 'tok-before-end',
            rating: 5,
            selectedTags: ['I felt heard and understood.']
        });
        assert.strictEqual(earlySubmit.status, 403);

        // Attempt submission without token -> 400/403
        const noTokSubmit = await apiReq('POST', '/api/feedback', {}, {
            bookingId: eligibleBooking._id.toString(),
            rating: 5
        });
        assert(noTokSubmit.status === 400 || noTokSubmit.status === 403);

        // Attempt submission with invalid tag -> 400
        const badTagSubmit = await apiReq('POST', '/api/feedback', {}, {
            bookingId: eligibleBooking._id.toString(),
            token: 'tok-eligible-1',
            rating: 5,
            selectedTags: ['Injected non-catalog tag']
        });
        assert.strictEqual(badTagSubmit.status, 400);

        // Spy on admin email relay via mock HTTP server AND check ONLY admin receives email (never customer!)
        const capturedEmails = [];
        const mockRelay = http.createServer((req, res) => {
            let data = '';
            req.on('data', c => data += c);
            req.on('end', () => {
                try { capturedEmails.push(JSON.parse(data)); } catch(e) {}
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, emailSent: true }));
            });
        });
        await new Promise(r => mockRelay.listen(0, '127.0.0.1', r));
        const mockRelayUrl = `http://127.0.0.1:${mockRelay.address().port}`;
        process.env.GOOGLE_REVIEW_RELAY_URL = mockRelayUrl;
        process.env.GOOGLE_RELAY_SECRET = 'test-relay-secret';

        // Valid multi-tag submission WITH publicConsent=true & displayNameConsent=false (Anonymous!)
        // Also test tampering attempt: send fake customerName/serviceName/moderationStatus -> must be ignored!
        const submit1 = await apiReq('POST', '/api/feedback', {}, {
            bookingId: eligibleBooking._id.toString(),
            token: 'tok-eligible-1',
            customerName: 'Tampered Fake Name',
            serviceName: 'Tampered Service',
            moderationStatus: 'Approved',
            rating: 5,
            selectedTags: [
                'I felt comfortable during the session.',
                'I felt heard and understood.',
                'The guidance was clear and helpful.'
            ],
            writtenFeedback: '', // Test Req 9: optional written feedback
            otherFeedback: 'Helpful follow-up exercises.',
            publicConsent: true,
            displayNameConsent: false
        });
        assert.strictEqual(submit1.status, 201);
        assert.strictEqual(submit1.body.success, true);
        assert.strictEqual(submit1.body.moderationStatus, 'Pending');

        // Verify email sent to admin ONLY, never customer
        assert.strictEqual(capturedEmails.length, 1, 'Exactly 1 admin notification email must be dispatched');
        assert(!capturedEmails[0].to.includes('ananya@example.com'), 'MUST NOT send feedback email to customer');
        assert(capturedEmails[0].to.includes('asha.suhasinim@gmail.com'), 'Admin recipient must receive notification');
        assert(capturedEmails[0].htmlBody.includes('Ananya Sharma'), 'Email must include authoritative customer name');
        assert(capturedEmails[0].htmlBody.includes('I felt heard and understood.'), 'Email must include selected tags');

        // Verify saved Feedback ignores tampered fields
        const savedFb1 = Array.from(inMemoryFeedback.values())[0];
        assert.strictEqual(savedFb1.customerName, 'Ananya Sharma', 'Must ignore frontend tampered customerName');
        assert.strictEqual(savedFb1.serviceName, 'Student Counselling / Therapy', 'Must ignore frontend tampered serviceName');
        assert.strictEqual(savedFb1.moderationStatus, 'Pending', 'Must default to Pending');

        // Duplicate submission prevention -> 409 Conflict
        const dupSubmit = await apiReq('POST', '/api/feedback', {}, {
            bookingId: eligibleBooking._id.toString(),
            token: 'tok-eligible-1',
            rating: 4,
            selectedTags: ['The session was engaging.']
        });
        assert.strictEqual(dupSubmit.status, 409, 'Duplicate feedback MUST return 409 Conflict');
        console.log('✔ [Req 8,9,10,11,17] Validated multi-tag submission, optional written feedback, duplicate prevention, and admin-only email');

        // Test Req 18: Email provider failure MUST NOT lose saved feedback
        await new Promise(r => mockRelay.close(r));
        process.env.GOOGLE_REVIEW_RELAY_URL = 'http://127.0.0.1:1'; // force connection failure
        const submitConsult = await apiReq('POST', '/api/feedback', {}, {
            bookingId: consultationBooking._id.toString(),
            token: 'tok-consult-20',
            rating: 5,
            selectedTags: ['I would recommend this service.'],
            writtenFeedback: 'Concise and calming consultation.',
            publicConsent: true,
            displayNameConsent: true // Opt-in to showing name
        });
        assert.strictEqual(submitConsult.status, 201, 'Feedback MUST persist even if email provider fails');
        const savedConsultFb = Array.from(inMemoryFeedback.values()).find(f => f.customerName === 'Vikram Rao');
        assert(savedConsultFb, 'Feedback record must exist in MongoDB despite email failure');
        assert.strictEqual(savedConsultFb.adminNotificationSent, false);
        assert(savedConsultFb.adminNotificationError, 'Failure should be logged on document');
        console.log('✔ [Req 18] Verified feedback persists safely even when admin email fails');

        // ------------------------------------------------------------------
        // TEST 4: Public Display Privacy, Consent Filtering & Admin Moderation
        // ------------------------------------------------------------------
        // Before approval, GET /api/feedback/public MUST return 0 items
        const pubBefore = await apiReq('GET', '/api/feedback/public');
        assert.strictEqual(pubBefore.status, 200);
        assert.strictEqual(pubBefore.body.feedback.length, 0, 'Pending feedback MUST NOT appear publicly');

        // Unauthorized Admin requests MUST fail with 401
        const unauthAdminGet = await apiReq('GET', '/api/admin/feedback');
        assert.strictEqual(unauthAdminGet.status, 401, 'Unauthenticated admin list MUST return 401');
        const unauthAdminMod = await apiReq('POST', `/api/admin/feedback/${savedFb1._id}/moderate`, {}, { action: 'approve' });
        assert.strictEqual(unauthAdminMod.status, 401, 'Unauthenticated admin moderation MUST return 401');

        // Admin sign in
        const loginRes = await apiReq('POST', '/api/admin/login', {}, { passcode: process.env.ADMIN_SECRET });
        assert.strictEqual(loginRes.status, 200);
        const adminToken = loginRes.body.token;
        assert(verifyAdminPortalToken(adminToken), 'Admin portal HMAC token must verify cleanly');

        // Admin filters by Pending -> finds both
        const adminPending = await apiReq('GET', '/api/admin/feedback?status=Pending', { 'x-admin-token': adminToken });
        assert.strictEqual(adminPending.status, 200);
        assert.strictEqual(adminPending.body.feedback.length, 2);

        // Approve Anonymous consented feedback (Ananya, publicConsent=true, displayNameConsent=false)
        const app1 = await apiReq('POST', `/api/admin/feedback/${savedFb1._id}/moderate`, { 'x-admin-token': adminToken }, { action: 'approve' });
        assert.strictEqual(app1.status, 200);
        assert.strictEqual(app1.body.feedback.moderationStatus, 'Approved');
        assert(app1.body.feedback.approvedAt, 'approvedAt timestamp must be set');

        // Approve Vikram (publicConsent=true, displayNameConsent=true)
        await apiReq('POST', `/api/admin/feedback/${savedConsultFb._id}/moderate`, { 'x-admin-token': adminToken }, { action: 'approve' });

        // Create a third private approved feedback (publicConsent=false) & fourth rejected feedback
        const pastPrivateBooking = new Booking({
            name: 'Private Client',
            email: 'priv@example.com',
            date: past60.date,
            slot: past60.slot,
            service: 'Individual Therapy / Counselling',
            duration: '45–60 min',
            durationMinutes: 60,
            status: 'approved',
            paymentStatus: 'paid',
            feedbackToken: 'tok-priv'
        });
        await pastPrivateBooking.save();
        await apiReq('POST', '/api/feedback', {}, {
            bookingId: pastPrivateBooking._id.toString(),
            token: 'tok-priv',
            rating: 5,
            selectedTags: ['I felt safe sharing my thoughts.'],
            writtenFeedback: 'Private thank you note.',
            publicConsent: false
        });
        const privFb = Array.from(inMemoryFeedback.values()).find(f => f.customerName === 'Private Client');
        await apiReq('POST', `/api/admin/feedback/${privFb._id}/moderate`, { 'x-admin-token': adminToken }, { action: 'approve' });

        // Check Public Feedback endpoint!
        const pubAfter = await apiReq('GET', '/api/feedback/public');
        assert.strictEqual(pubAfter.status, 200);
        assert.strictEqual(pubAfter.body.feedback.length, 2, 'Only Approved + publicConsent=true records may appear publicly');

        const anonItem = pubAfter.body.feedback.find(f => f.isAnonymous === true);
        assert(anonItem, 'Anonymous consented item must be present');
        assert.strictEqual(anonItem.displayName, 'Anonymous Client');
        assert.strictEqual(anonItem.customerName, undefined, 'Real customerName MUST NOT exist on anonymous public API response');
        assert.strictEqual(anonItem.bookingId, undefined, 'bookingId MUST NOT be exposed on public API');
        assert(!JSON.stringify(pubAfter.body).includes('Ananya Sharma'), 'Anonymous customer name MUST NEVER appear in public API JSON');
        assert(!JSON.stringify(pubAfter.body).includes('Private Client'), 'Non-consented feedback MUST NEVER appear in public API JSON');

        const namedItem = pubAfter.body.feedback.find(f => f.isAnonymous === false);
        assert(namedItem && namedItem.displayName === 'Vikram Rao', 'Explicitly consented displayNameConsent=true displays name');

        // Reject feedback test via Admin API
        const pastRejectBooking = new Booking({
            name: 'Reject Test',
            email: 'rej@example.com',
            date: past30.date,
            slot: past30.slot,
            service: 'Consultation',
            duration: '15–20 min',
            durationMinutes: 20,
            status: 'approved',
            paymentStatus: 'paid',
            feedbackToken: 'tok-rej-test'
        });
        await pastRejectBooking.save();
        await apiReq('POST', '/api/feedback', {}, {
            bookingId: pastRejectBooking._id.toString(),
            token: 'tok-rej-test',
            rating: 3,
            selectedTags: ['The session met my expectations.'],
            publicConsent: true
        });
        const rejFb = Array.from(inMemoryFeedback.values()).find(f => f.customerName === 'Reject Test');
        const rejRes = await apiReq('POST', `/api/admin/feedback/${rejFb._id}/moderate`, { 'x-admin-token': adminToken }, { action: 'reject' });
        assert.strictEqual(rejRes.status, 200);
        assert.strictEqual(rejRes.body.feedback.moderationStatus, 'Rejected');

        const pubAfterRej = await apiReq('GET', '/api/feedback/public');
        assert.strictEqual(pubAfterRej.body.feedback.length, 2, 'Rejected feedback MUST stay private even with publicConsent=true');
        console.log('✔ [Req 12,13,14,15,16] Verified Admin auth, status filters, approve/reject, consent filtering, and anonymous privacy');

        // ------------------------------------------------------------------
        // TEST 5: Headless Browser UI Verification (Desktop & 375px Mobile)
        // ------------------------------------------------------------------
        let puppeteer;
        try {
            puppeteer = (await import('puppeteer')).default;
        } catch(e) {
            console.warn('⚠ Puppeteer not importable, skipping browser check:', e.message);
        }

        if (puppeteer && fs.existsSync(path.resolve('dist/index.html'))) {
            // Serve built dist/ directory on ephemeral HTTP port + mount feedback API
            const distDir = path.resolve('dist');
            const staticServer = http.createServer((req, res) => {
                const reqPath = req.url.split('?')[0];
                if (reqPath.startsWith('/api/') || reqPath === '/health') {
                    return app(req, res);
                }
                let filePath = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
                if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
                    filePath = path.join(distDir, 'index.html');
                }
                const ext = path.extname(filePath).toLowerCase();
                const mimeMap = {
                    '.html': 'text/html',
                    '.js': 'application/javascript',
                    '.css': 'text/css',
                    '.jpg': 'image/jpeg',
                    '.png': 'image/png',
                    '.svg': 'image/svg+xml',
                    '.json': 'application/json'
                };
                res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
                fs.createReadStream(filePath).pipe(res);
            });

            await new Promise(r => staticServer.listen(0, '127.0.0.1', r));
            const webUrl = `http://127.0.0.1:${staticServer.address().port}`;
            console.log(`[TEST BROWSER] Serving built frontend + backend on ${webUrl}`);

            const browserCandidates = [
                'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
                'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
                'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
            ];
            const foundExec = browserCandidates.find(p => fs.existsSync(p));
            const browser = await puppeteer.launch({
                executablePath: foundExec || undefined,
                headless: true,
                args: ['--no-sandbox', '--disable-setuid-sandbox']
            });
            try {
                const page = await browser.newPage();

                // Rewrite API URLs (both production Render and localhost:3000) in frontend JS calls to our local test API server
                await page.setRequestInterception(true);
                page.on('request', req => {
                    const url = req.url();
                    if (url.startsWith('https://asha-mental-wellness-the-therapyst.onrender.com')) {
                        const localUrl = url.replace('https://asha-mental-wellness-the-therapyst.onrender.com', apiBaseUrl);
                        return req.continue({ url: localUrl });
                    }
                    if (url.startsWith('http://localhost:3000')) {
                        const localUrl = url.replace('http://localhost:3000', apiBaseUrl);
                        return req.continue({ url: localUrl });
                    }
                    return req.continue();
                });

                // Desktop test (1280x800): Returning customer with pending eligible feedback
                await page.setViewport({ width: 1280, height: 800 });

                // Create fresh eligible past booking for UI test
                const uiBooking = new Booking({
                    name: 'Meera Nair',
                    email: 'meera@example.com',
                    date: past60.date,
                    slot: past60.slot,
                    service: 'Family Therapy / Counselling',
                    duration: '45–60 min',
                    durationMinutes: 60,
                    status: 'approved',
                    paymentStatus: 'paid',
                    feedbackToken: 'tok-ui-test-1'
                });
                await uiBooking.save();

                await page.evaluateOnNewDocument((bId, bTok) => {
                    localStorage.setItem('asha_pending_feedback_bookings', JSON.stringify([
                        { bookingId: bId, token: bTok, savedAt: Date.now() }
                    ]));
                }, uiBooking._id.toString(), 'tok-ui-test-1');

                await page.goto(webUrl, { waitUntil: 'networkidle2' });

                // Wait for Public Section rendering & Returning Pending Prompt
                await page.waitForSelector('#publicSessionFeedbackContainer .session-feedback-card', { timeout: 8000 });
                const publicText = await page.$eval('#publicSessionFeedbackContainer', el => el.innerText);
                assert(publicText.includes('Anonymous Client'), 'Public UI must display Anonymous Client');
                assert(!publicText.includes('Ananya Sharma'), 'Public UI MUST NOT display Ananya Sharma');
                assert(!publicText.includes('Private Client'), 'Public UI MUST NOT display private feedback');

                await page.waitForSelector('#pendingFeedbackPrompt', { visible: true, timeout: 8000 });
                console.log('✔ [Req 6,15,16] Returning customer sees Pending Feedback Prompt & Public Section respects anonymity');

                // Click Share Feedback -> opens "How Was Your Session?" modal
                await page.click('#openPendingFeedbackBtn');
                await page.waitForSelector('#sessionFeedbackForm', { visible: true, timeout: 5000 });

                // Verify all 30 tags rendered
                const tagCount = await page.$$eval('.feedback-tag-pill', els => els.length);
                assert.strictEqual(tagCount, 30, 'Feedback modal must render all 30 quick feedback tags');

                // Select 5 stars, pick multiple tags, test Clear Tags, re-select, submit
                await page.click('.feedback-star-btn[data-rating="5"]');
                const pills = await page.$$('.feedback-tag-pill');
                await pills[0].click();
                await pills[7].click();
                let selText = await page.$eval('#feedbackSelectedCount', el => el.textContent);
                assert.strictEqual(selText.trim(), '2 selected');

                await page.click('#clearFeedbackTagsBtn');
                selText = await page.$eval('#feedbackSelectedCount', el => el.textContent);
                assert.strictEqual(selText.trim(), '0 selected', 'Clear Selected Tags must reset selection to 0');

                await pills[2].click();
                await pills[24].click();
                await page.type('#feedbackWrittenInput', 'Very thoughtful and supportive session.');
                await page.click('#feedbackPublicConsent');
                await page.click('#submitFeedbackBtn');

                await page.waitForFunction(
                    () => document.body.innerText.includes('Thank You for Sharing Your Feedback'),
                    { timeout: 8000 }
                );
                console.log('✔ [Req 7,8,9,10] Verified all 30 feedback tags, clear tags, star rating, consent & submission in browser');

                // Verify Mobile 375px responsiveness (no horizontal overflow on index.html or review-management.html)
                await page.setViewport({ width: 375, height: 812 });
                await page.goto(webUrl, { waitUntil: 'networkidle2' });
                const overflowIndex = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
                assert.strictEqual(overflowIndex, false, 'Mobile 375px on index.html must have zero horizontal overflow');

                // Verify Req 5: Active customer staying on site gets auto-displayed feedback modal when session end is reached
                const nearEndStart = makeISTDateAndSlot(-20);
                const autoDisplayBooking = new Booking({
                    name: 'Active User AutoTrigger',
                    email: 'active@example.com',
                    date: nearEndStart.date,
                    slot: nearEndStart.slot,
                    service: 'Consultation',
                    duration: '15–20 min',
                    durationMinutes: 20,
                    sessionStartTime: new Date(Date.now() - 19 * 60 * 1000),
                    sessionEndTime: new Date(Date.now() + 2000), // Ends in 2 seconds!
                    status: 'approved',
                    paymentStatus: 'paid',
                    feedbackToken: 'tok-auto-trigger-1'
                });
                await autoDisplayBooking.save();

                const activePage = await browser.newPage();
                await activePage.setViewport({ width: 1280, height: 800 });
                await activePage.setRequestInterception(true);
                activePage.on('request', req => {
                    const url = req.url();
                    if (url.startsWith('https://asha-mental-wellness-the-therapyst.onrender.com')) {
                        return req.continue({ url: url.replace('https://asha-mental-wellness-the-therapyst.onrender.com', apiBaseUrl) });
                    }
                    if (url.startsWith('http://localhost:3000')) {
                        return req.continue({ url: url.replace('http://localhost:3000', apiBaseUrl) });
                    }
                    return req.continue();
                });
                await activePage.evaluateOnNewDocument((bId, bTok) => {
                    localStorage.setItem('asha_pending_feedback_bookings', JSON.stringify([
                        { bookingId: bId, token: bTok, savedAt: Date.now() }
                    ]));
                }, autoDisplayBooking._id.toString(), 'tok-auto-trigger-1');
                await activePage.goto(webUrl, { waitUntil: 'networkidle2' });
                // Wait up to 8s for scheduled session end timer to fire and automatically open modal
                await activePage.waitForSelector('#sessionFeedbackForm', { visible: true, timeout: 8000 });
                const prefillText = await activePage.$eval('.feedback-prefill-card', el => el.innerText);
                assert(prefillText.includes('Active User AutoTrigger'), 'Auto-opened form must prefill customer name securely');
                console.log('✔ [Req 5] Verified active customer staying on website automatically receives How Was Your Session? form at session end');
                await activePage.close();

                // Test Admin Feedback Management UI on 375px mobile
                const portalToken = createAdminPortalToken();
                await page.goto(`${webUrl}/review-management.html?view=feedback&portalToken=${encodeURIComponent(portalToken)}`, { waitUntil: 'networkidle2' });
                await page.waitForSelector('.fb-admin-card', { timeout: 8000 });
                const overflowAdmin = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
                assert.strictEqual(overflowAdmin, false, 'Mobile 375px on Admin Feedback Management must have zero horizontal overflow');
                console.log('✔ [Req 12,21] Verified Desktop & 375px Mobile responsiveness on Public Site and Admin Feedback Portal');
            } finally {
                await browser.close();
                await new Promise(r => staticServer.close(r));
            }
        }

        console.log('\n====================================================================');
        console.log('🎉 ALL SESSION FEEDBACK SYSTEM TESTS PASSED!');
        console.log('====================================================================\n');
    } finally {
        if (apiServer) apiServer.close();
    }
}

runBackendTests().catch(err => {
    console.error('\n❌ SESSION FEEDBACK TEST SUITE FAILED:', err);
    process.exit(1);
});
