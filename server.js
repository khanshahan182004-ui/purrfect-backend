const express = require("express");
const bcrypt = require("bcrypt");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const pool = require("./db");
const { Resend } = require("resend");
const app = express();
const resend = new Resend(process.env.RESEND_API_KEY);
const PORT = 5000;
app.use(express.json({ limit: "2mb" }));
const uploadsDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadsDir, { recursive: true });
app.use("/uploads", express.static(uploadsDir));
const upload = multer({
storage: multer.diskStorage({
destination: (_req, _file, cb) => cb(null, uploadsDir),
filename: (_req, file, cb) => {
const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
cb(null, `cat_${Date.now()}_${Math.random().toString(36).slice(2, 10)}${ext}`);
}
}),
limits: { fileSize: 5 * 1024 * 1024 },
fileFilter: (_req, file, cb) => {
if (!file.mimetype || !file.mimetype.startsWith("image/")) {
return cb(new Error("Only image files are allowed"));
}
cb(null, true);
}
});
const chatUpload = multer({
storage: multer.diskStorage({
destination: (_req, _file, cb) => cb(null, uploadsDir),
filename: (_req, file, cb) => {
const ext = path.extname(file.originalname || "").toLowerCase() || ".bin";
cb(null, `chat_${Date.now()}_${Math.random().toString(36).slice(2, 10)}${ext}`);
}
}),
limits: { fileSize: 5 * 1024 * 1024 }
});
// =====================================================
// NOTIFICATIONS SETUP + HELPER
// =====================================================
async function ensureNotificationSchema() {
try {
await pool.query(`
CREATE TABLE IF NOT EXISTS notifications (
id SERIAL PRIMARY KEY,
cat_id INTEGER NOT NULL REFERENCES cat_profiles(id) ON DELETE CASCADE,
type VARCHAR(50) NOT NULL,
title VARCHAR(255) NOT NULL,
message TEXT NOT NULL,
related_cat_id INTEGER REFERENCES cat_profiles(id) ON DELETE SET NULL,
related_match_id INTEGER REFERENCES matches(id) ON DELETE SET NULL,
is_read BOOLEAN DEFAULT false,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
)
`);
await pool.query(`
CREATE INDEX IF NOT EXISTS idx_notifications_cat_id
ON notifications(cat_id, created_at DESC)
`);
await pool.query(`
CREATE INDEX IF NOT EXISTS idx_notifications_unread
ON notifications(cat_id, is_read)
`);
} catch (error) {
console.error("Notification schema setup error:", error);
}
}
async function ensurePresenceSchema() {
try {
await pool.query(`ALTER TABLE cat_profiles ADD COLUMN IF NOT EXISTS last_seen TIMESTAMP`);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_cat_profiles_last_seen ON cat_profiles(last_seen)`);
} catch (error) {
console.error("Presence schema setup error:", error);
}
}
const PRESENCE_ONLINE_WINDOW_SECONDS = 90;
async function ensureCommunicationSchema() {
try {
await pool.query(`
CREATE TABLE IF NOT EXISTS chat_blocks (
id SERIAL PRIMARY KEY,
blocker_cat_id INTEGER NOT NULL REFERENCES cat_profiles(id) ON DELETE CASCADE,
blocked_cat_id INTEGER NOT NULL REFERENCES cat_profiles(id) ON DELETE CASCADE,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
UNIQUE (blocker_cat_id, blocked_cat_id),
CHECK (blocker_cat_id <> blocked_cat_id)
)
`);
await pool.query(`
CREATE TABLE IF NOT EXISTS chat_reports (
id SERIAL PRIMARY KEY,
reporter_cat_id INTEGER NOT NULL REFERENCES cat_profiles(id) ON DELETE CASCADE,
reported_cat_id INTEGER NOT NULL REFERENCES cat_profiles(id) ON DELETE CASCADE,
reason TEXT NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
CHECK (reporter_cat_id <> reported_cat_id)
)
`);
await pool.query(`
CREATE TABLE IF NOT EXISTS phone_requests (
id SERIAL PRIMARY KEY,
requester_cat_id INTEGER NOT NULL REFERENCES cat_profiles(id) ON DELETE CASCADE,
requested_cat_id INTEGER NOT NULL REFERENCES cat_profiles(id) ON DELETE CASCADE,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
status VARCHAR(20) NOT NULL DEFAULT 'pending',
UNIQUE (requester_cat_id, requested_cat_id)
)
`);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_chat_blocks_blocker ON chat_blocks(blocker_cat_id, blocked_cat_id)`);
await pool.query(`CREATE INDEX IF NOT EXISTS idx_chat_reports_reported ON chat_reports(reported_cat_id, created_at DESC)`);
} catch (error) {
console.error("Communication schema setup error:", error);
}
}
async function createNotification({
catId,
type,
title,
message,
relatedCatId = null,
relatedMatchId = null
}) {
if (!Number.isInteger(Number(catId)) || Number(catId) <= 0) return null;
const result = await pool.query(
`INSERT INTO notifications
(cat_id, type, title, message, related_cat_id, related_match_id)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING *`,
[
Number(catId),
type,
title,
message,
relatedCatId ? Number(relatedCatId) : null,
relatedMatchId ? Number(relatedMatchId) : null
]
);
return result.rows[0];
}
// =====================================================
// HOME
// =====================================================
app.get("/", (req, res) => {
res.send("Purr-fect Backend is running! n");
});
// =====================================================
// REGISTER USER
// =====================================================
app.post("/api/users", async (req, res) => {
try {
const { name, email, password } = req.body;
if (!name || !email || !password) {
return res.status(400).json({
message: "Name, email and password are required"
});
}
const existingUser = await pool.query(
"SELECT id FROM users WHERE email = $1",
[email]
);
if (existingUser.rows.length > 0) {
return res.status(400).json({
message: "User already exists"
});
}
const passwordHash = await bcrypt.hash(password, 10);
const result = await pool.query(
`
INSERT INTO users (name, email, password_hash)
VALUES ($1, $2, $3)
RETURNING id, name, email, created_at
`,
[name, email, passwordHash]
);
res.status(201).json({
message: "User registered successfully",
user: result.rows[0]
});
} catch (error) {
console.error("Register error:", error);
res.status(500).json({
message: "Registration failed",
error: error.message
});
}
});
// =====================================================
// LOGIN
// =====================================================
app.post("/api/login", async (req, res) => {
console.log("PURRFECT_LOGIN: LOGIN REQUEST RECEIVED");
try {
const { email, password } = req.body;
console.log("PURRFECT_LOGIN: LOGIN DB QUERY START");
const result = await pool.query(
"SELECT * FROM users WHERE email = $1",
[email]
);
console.log("PURRFECT_LOGIN: LOGIN DB QUERY FINISHED");
if (result.rows.length === 0) {
return res.status(401).json({
message: "Invalid email or password"
});
}
const user = result.rows[0];
const passwordMatch = await bcrypt.compare(
password,
user.password_hash
);
if (!passwordMatch) {
return res.status(401).json({
message: "Invalid email or password"
});
}
res.json({
message: "Login successful",
user: {
id: user.id,
name: user.name,
email: user.email
}
});
} catch (error) {
console.error("Login error:", error);
res.status(500).json({
message: "Login failed",
error: error.message
});
}
});
// =====================================================
// GET CAT PROFILE BY USER ID
// =====================================================
app.get("/api/users/:userId/cat", async (req, res) => {
try {
const { userId } = req.params;
const result = await pool.query(
`
SELECT
cp.*,
COALESCE(
json_agg(
json_build_object(
'id', cph.id,
'photo_url', cph.photo_url
)
)
FILTER (WHERE cph.id IS NOT NULL),
'[]'
) AS photos
FROM cat_profiles cp
LEFT JOIN cat_photos cph
ON cp.id = cph.cat_id
WHERE cp.user_id = $1
GROUP BY cp.id
`,
[userId]
);
if (result.rows.length === 0) {
return res.status(404).json({
message: "Cat profile not found"
});
}
res.json({
message: "Cat profile fetched successfully",
cat: result.rows[0]
});
} catch (error) {
console.error("Get cat by user error:", error);
res.status(500).json({
message: "Failed to fetch cat profile",
error: error.message
});
}
});
// =====================================================
// CREATE CAT PROFILE
// =====================================================
app.post("/api/cats", async (req, res) => {
try {
const {
user_id,
name,
age,
breed,
gender,
bio
} = req.body;
const result = await pool.query(
`
INSERT INTO cat_profiles
(user_id, name, age, breed, gender, bio)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING *
`,
[user_id, name, age, breed, gender, bio]
);
res.status(201).json({
message: "Cat profile created successfully",
cat: result.rows[0]
});
} catch (error) {
console.error("Create cat error:", error);
res.status(500).json({
message: "Failed to create cat profile",
error: error.message
});
}
});
// =====================================================
// GET ALL CATS
// DISTANCE + NEAREST FIRST + MAX DISTANCE FILTER
// =====================================================
app.get("/api/cats", async (req, res) => {
try {
const { cat_id, max_distance } = req.query;
let referenceCat = null;
// ==========================================
// GET REFERENCE CAT
// ==========================================
if (cat_id) {
const referenceResult = await pool.query(
`
SELECT
id,
latitude,
longitude
FROM cat_profiles
WHERE id = $1
`,
[cat_id]
);
if (referenceResult.rows.length === 0) {
return res.status(404).json({
message: "Reference cat not found"
});
}
referenceCat = referenceResult.rows[0];
// A missing reference location must not block Discover.
if (
referenceCat.latitude === null ||
referenceCat.longitude === null
) {
referenceCat = {
...referenceCat,
latitude: null,
longitude: null
};
}
}
// ==========================================
// MAX DISTANCE VALIDATION
// ==========================================
let maxDistance = null;
if (max_distance !== undefined) {
maxDistance = Number(max_distance);
if (
isNaN(maxDistance) ||
maxDistance < 0
) {
return res.status(400).json({
message:
"max_distance must be a valid positive number"
});
}
}
// ==========================================
// GET CATS + PHOTOS
// ==========================================
const result = await pool.query(
`
SELECT
cp.*,
COALESCE(
json_agg(
json_build_object(
'id', cph.id,
'photo_url', cph.photo_url
)
)
FILTER (WHERE cph.id IS NOT NULL),
'[]'
) AS photos
FROM cat_profiles cp
LEFT JOIN cat_photos cph
ON cp.id = cph.cat_id
GROUP BY cp.id
ORDER BY cp.id DESC
`
);
// ==========================================
// HAVERSINE
// ==========================================
const toRadians = (degrees) => {
return degrees * (Math.PI / 180);
};
const R = 6371;
let cats = result.rows
.filter((cat) => {
if (
cat_id &&
Number(cat.id) === Number(cat_id)
) {
return false;
}
return true;
})
.map((cat) => {
let distance_km = null;
if (
referenceCat &&
cat.latitude !== null &&
cat.longitude !== null
) {
const lat1 = toRadians(
Number(referenceCat.latitude)
);
const lat2 = toRadians(
Number(cat.latitude)
);
const deltaLat = toRadians(
Number(cat.latitude) -
Number(referenceCat.latitude)
);
const deltaLon = toRadians(
Number(cat.longitude) -
Number(referenceCat.longitude)
);
const a =
Math.sin(deltaLat / 2) ** 2 +
Math.cos(lat1) *
Math.cos(lat2) *
Math.sin(deltaLon / 2) ** 2;
const c =
Math.atan2(
Math.sqrt(a),
Math.sqrt(1 - a)
);
distance_km = Number(
(R * c).toFixed(2)
);
}
return {
...cat,
distance_km
};
});
// ==========================================
// DISTANCE FILTER
// ==========================================
if (maxDistance !== null) {
cats = cats.filter((cat) => {
if (cat.distance_km === null) {
return false;
}
return cat.distance_km <= maxDistance;
});
}
// ==========================================
// NEAREST FIRST
// ==========================================
cats.sort((a, b) => {
if (a.distance_km === null) {
return 1;
}
if (b.distance_km === null) {
return -1;
}
return a.distance_km - b.distance_km;
});
// ==========================================
// RESPONSE
// ==========================================
res.json({
message: "Cats fetched successfully",
reference_cat_id: cat_id
? Number(cat_id)
: null,
max_distance_km: maxDistance,
total_cats: cats.length,
cats
});
} catch (error) {
console.error("Get cats error:", error);
res.status(500).json({
message: "Failed to fetch cats",
error: error.message
});
}
});
// =====================================================
// GET SINGLE CAT
// =====================================================
app.get("/api/cats/:id", async (req, res) => {
try {
const { id } = req.params;
const result = await pool.query(
`
SELECT
cp.*,
COALESCE(
json_agg(
json_build_object(
'id', cph.id,
'photo_url', cph.photo_url
)
)
FILTER (WHERE cph.id IS NOT NULL),
'[]'
) AS photos
FROM cat_profiles cp
LEFT JOIN cat_photos cph
ON cp.id = cph.cat_id
WHERE cp.id = $1
GROUP BY cp.id
`,
[id]
);
if (result.rows.length === 0) {
return res.status(404).json({
message: "Cat not found"
});
}
res.json({
message: "Cat fetched successfully",
cat: result.rows[0]
});
} catch (error) {
console.error("Get cat error:", error);
res.status(500).json({
message: "Failed to fetch cat",
error: error.message
});
}
});
// =====================================================
// UPDATE CAT
// =====================================================
app.put("/api/cats/:id", async (req, res) => {
try {
const { id } = req.params;
const {
name,
age,
breed,
gender,
bio
} = req.body;
const result = await pool.query(
`
UPDATE cat_profiles
SET
name = $1,
age = $2,
breed = $3,
gender = $4,
bio = $5
WHERE id = $6
RETURNING *
`,
[name, age, breed, gender, bio, id]
);
if (result.rows.length === 0) {
return res.status(404).json({
message: "Cat not found"
});
}
res.json({
message: "Cat updated successfully",
cat: result.rows[0]
});
} catch (error) {
console.error("Update cat error:", error);
res.status(500).json({
message: "Failed to update cat",
error: error.message
});
}
});
// =====================================================
// DELETE CAT
// =====================================================
app.delete("/api/cats/:id", async (req, res) => {
try {
const { id } = req.params;
const result = await pool.query(
`
DELETE FROM cat_profiles
WHERE id = $1
RETURNING *
`,
[id]
);
if (result.rows.length === 0) {
return res.status(404).json({
message: "Cat not found"
});
}
res.json({
message: "Cat deleted successfully"
});
} catch (error) {
console.error("Delete cat error:", error);
res.status(500).json({
message: "Failed to delete cat",
error: error.message
});
}
});
// =====================================================
// ADD CAT PHOTO
// =====================================================
app.post("/api/cats/:catId/photos", upload.single("photo"), async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
const catExists = await pool.query(
"SELECT id FROM cat_profiles WHERE id = $1",
[catId]
);
if (catExists.rows.length === 0) {
return res.status(404).json({ message: "Cat not found" });
}
if (!req.file) {
return res.status(400).json({ message: "Photo file is required" });
}
const photoUrl = `/uploads/${req.file.filename}`;
const result = await pool.query(
`
INSERT INTO cat_photos (cat_id, photo_url)
VALUES ($1, $2)
RETURNING *
`,
[catId, photoUrl]
);
res.status(201).json({
message: "Cat photo added successfully",
photo: result.rows[0]
});
} catch (error) {
console.error("Add photo error:", error);
if (req.file) {
try { fs.unlinkSync(req.file.path); } catch (_) {}
}
res.status(500).json({
message: "Failed to add cat photo"
});
}
});
// =====================================================
// LIKE CAT
// =====================================================
app.post("/api/cats/:catId/like", async (req, res) => {
try {
const { catId } = req.params;
const { liked_cat_id } = req.body;
const existingLike = await pool.query(
`
SELECT id
FROM cat_likes
WHERE liker_cat_id = $1
AND liked_cat_id = $2
`,
[catId, liked_cat_id]
);
if (existingLike.rows.length > 0) {
return res.json({
message: "Already liked"
});
}
await pool.query(
`
INSERT INTO cat_likes
(liker_cat_id, liked_cat_id)
VALUES ($1, $2)
`,
[catId, liked_cat_id]
);
const mutualLike = await pool.query(
`
SELECT id
FROM cat_likes
WHERE liker_cat_id = $1
AND liked_cat_id = $2
`,
[liked_cat_id, catId]
);
if (mutualLike.rows.length > 0) {
const existingMatch = await pool.query(
`
SELECT id
FROM matches
WHERE
(cat1_id = $1 AND cat2_id = $2)
OR
(cat1_id = $2 AND cat2_id = $1)
`,
[catId, liked_cat_id]
);
if (existingMatch.rows.length === 0) {
const match = await pool.query(
`
INSERT INTO matches
(cat1_id, cat2_id)
VALUES ($1, $2)
RETURNING *
`,
[catId, liked_cat_id]
);
const catNames = await pool.query(
`SELECT id, name FROM cat_profiles WHERE id IN ($1, $2)`,
[catId, liked_cat_id]
);
const cat1Name = catNames.rows.find(row => Number(row.id) === Number(catId))?.name || "A cat";
const cat2Name = catNames.rows.find(row => Number(row.id) === Number(liked_cat_id))?.name || "A cat";
await Promise.all([
createNotification({
catId: Number(liked_cat_id),
type: "match",
title: "It's a Match! n¤nn",
message: `${cat1Name} and ${cat2Name} liked each other.`,
relatedCatId: Number(catId),
relatedMatchId: match.rows[0].id
}),
createNotification({
catId: Number(catId),
type: "match",
title: "It's a Match! n¤nn",
message: `You and ${cat2Name} liked each other.`,
relatedCatId: Number(liked_cat_id),
relatedMatchId: match.rows[0].id
})
]);
return res.json({
message: "It's a match! n¤nn",
match: match.rows[0]
});
}
}
const likerNameResult = await pool.query(
`SELECT name FROM cat_profiles WHERE id = $1`,
[catId]
);
const likerName = likerNameResult.rows[0]?.name || "A cat";
await createNotification({
catId: Number(liked_cat_id),
type: "like",
title: "New Like ¤n",
message: `${likerName} liked your cat.`,
relatedCatId: Number(catId)
});
res.json({
message: "Cat liked successfully"
});
} catch (error) {
console.error("Like error:", error);
res.status(500).json({
message: "Failed to like cat",
error: error.message
});
}
});
// =====================================================
// GET CAT MATCHES
// =====================================================
app.get("/api/cats/:id/matches", async (req, res) => {
try {
const { id } = req.params;
const result = await pool.query(
`
SELECT
m.id AS match_id,
CASE
WHEN m.cat1_id = $1
THEN m.cat2_id
ELSE m.cat1_id
END AS matched_cat_id,
cp.name,
cp.age,
cp.breed,
cp.gender,
cp.bio,
cp.last_seen,
(cp.last_seen IS NOT NULL AND cp.last_seen >= NOW() - ($2 * INTERVAL '1 second')) AS online,
CASE
WHEN cp.last_seen IS NULL THEN 'Last seen unavailable'
WHEN cp.last_seen >= NOW() - ($2 * INTERVAL '1 second') THEN 'Online'
WHEN NOW() - cp.last_seen < INTERVAL '1 minute' THEN 'Last seen just now'
WHEN NOW() - cp.last_seen < INTERVAL '1 hour' THEN 'Last seen ' || FLOOR(EXTRACT(EPOCH FROM (NOW() - cp.last_seen)) / 60)::int || '
min ago'
WHEN NOW() - cp.last_seen < INTERVAL '1 day' THEN 'Last seen ' || FLOOR(EXTRACT(EPOCH FROM (NOW() - cp.last_seen)) / 3600)::int || '
hr ago'
ELSE 'Last seen ' || TO_CHAR(cp.last_seen AT TIME ZONE 'UTC', 'dd Mon yyyy, HH24:MI')
END AS last_seen_label
FROM matches m
JOIN cat_profiles cp
ON cp.id = CASE
WHEN m.cat1_id = $1
THEN m.cat2_id
ELSE m.cat1_id
END
WHERE
m.cat1_id = $1
OR m.cat2_id = $1
ORDER BY m.id DESC
`,
[id, PRESENCE_ONLINE_WINDOW_SECONDS]
);
res.json({
message: "Matches fetched successfully",
matches: result.rows
});
} catch (error) {
console.error("Matches error:", error);
res.status(500).json({
message: "Failed to fetch matches",
error: error.message
});
}
});
// =====================================================
// UPDATE CAT LOCATION
// =====================================================
app.put("/api/cats/:catId/location", async (req, res) => {
try {
const { catId } = req.params;
const { latitude, longitude } = req.body;
if (
latitude === undefined ||
longitude === undefined
) {
return res.status(400).json({
message: "Latitude and longitude are required"
});
}
if (
typeof latitude !== "number" ||
typeof longitude !== "number"
) {
return res.status(400).json({
message: "Latitude and longitude must be numbers"
});
}
if (latitude < -90 || latitude > 90) {
return res.status(400).json({
message: "Invalid latitude"
});
}
if (longitude < -180 || longitude > 180) {
return res.status(400).json({
message: "Invalid longitude"
});
}
const result = await pool.query(
`
UPDATE cat_profiles
SET
latitude = $1,
longitude = $2
WHERE id = $3
RETURNING id, name, latitude, longitude
`,
[latitude, longitude, catId]
);
if (result.rows.length === 0) {
return res.status(404).json({
message: "Cat not found"
});
}
res.json({
message: "Cat location updated successfully",
cat: result.rows[0]
});
} catch (error) {
console.error("Update location error:", error);
res.status(500).json({
message: "Failed to update cat location",
error: error.message
});
}
});
// =====================================================
// DISTANCE BETWEEN TWO CATS
// =====================================================
app.get(
"/api/cats/:catId/distance/:otherCatId",
async (req, res) => {
try {
const { catId, otherCatId } = req.params;
if (catId === otherCatId) {
return res.status(400).json({
message:
"Cannot calculate distance between the same cat"
});
}
const result = await pool.query(
`
SELECT
id,
name,
latitude,
longitude
FROM cat_profiles
WHERE id IN ($1, $2)
`,
[catId, otherCatId]
);
if (result.rows.length < 2) {
return res.status(404).json({
message: "One or both cats not found"
});
}
const cat1 = result.rows.find(
cat => Number(cat.id) === Number(catId)
);
const cat2 = result.rows.find(
cat => Number(cat.id) === Number(otherCatId)
);
if (
cat1.latitude === null ||
cat1.longitude === null ||
cat2.latitude === null ||
cat2.longitude === null
) {
return res.status(400).json({
message:
"Location not available for one or both cats"
});
}
const toRadians = (degrees) =>
degrees * (Math.PI / 180);
const R = 6371;
const lat1 = toRadians(
Number(cat1.latitude)
);
const lat2 = toRadians(
Number(cat2.latitude)
);
const deltaLat = toRadians(
Number(cat2.latitude) -
Number(cat1.latitude)
);
const deltaLon = toRadians(
Number(cat2.longitude) -
Number(cat1.longitude)
);
const a =
Math.sin(deltaLat / 2) ** 2 +
Math.cos(lat1) *
Math.cos(lat2) *
Math.sin(deltaLon / 2) ** 2;
const c =
Math.atan2(
Math.sqrt(a),
Math.sqrt(1 - a)
);
const distance = R * c;
res.json({
message: "Distance calculated successfully",
from_cat_id: Number(catId),
from_cat_name: cat1.name,
to_cat_id: Number(otherCatId),
to_cat_name: cat2.name,
distance_km: Number(distance.toFixed(2))
});
} catch (error) {
console.error("Distance error:", error);
res.status(500).json({
message: "Failed to calculate distance",
error: error.message
});
}
}
);
// =====================================================
// CHAT FILE UPLOAD
// =====================================================
app.post("/api/matches/:matchId/files", chatUpload.single("file"), async (req, res) => {
try {
const matchId = Number(req.params.matchId);
const senderCatId = Number(req.body.sender_cat_id);
if (!Number.isInteger(matchId) || matchId <= 0 || !Number.isInteger(senderCatId) || senderCatId <= 0) {
return res.status(400).json({ message: "Valid match ID and sender cat ID are required" });
}
const matchCheck = await pool.query(
`SELECT id FROM matches WHERE id = $1 AND (cat1_id = $2 OR cat2_id = $2)`,
[matchId, senderCatId]
);
if (matchCheck.rows.length === 0) {
if (req.file?.path) fs.unlink(req.file.path, () => {});
return res.status(403).json({ message: "You are not part of this match" });
}
if (!req.file) {
return res.status(400).json({ message: "File is required" });
}
res.status(201).json({
message: "File uploaded successfully",
file: {
name: req.file.originalname,
mime_type: req.file.mimetype,
size: req.file.size,
url: `/uploads/${req.file.filename}`
}
});
} catch (error) {
console.error("Chat file upload error:", error);
if (req.file?.path) fs.unlink(req.file.path, () => {});
res.status(500).json({ message: "Failed to upload chat file", error: error.message });
}
});
// =====================================================
// SEND MESSAGE
// =====================================================
app.post(
"/api/matches/:matchId/messages",
async (req, res) => {
try {
const { matchId } = req.params;
const {
sender_cat_id,
receiver_cat_id,
message
} = req.body;
const matchIdNumber = Number(matchId);
const senderId = Number(sender_cat_id);
const receiverId = Number(receiver_cat_id);
const cleanMessage = typeof message === "string" ? message.trim() : "";
if (
!Number.isInteger(matchIdNumber) || matchIdNumber <= 0 ||
!Number.isInteger(senderId) || senderId <= 0 ||
!Number.isInteger(receiverId) || receiverId <= 0 ||
!cleanMessage
) {
return res.status(400).json({
message: "Valid match ID, sender, receiver and message are required"
});
}
if (senderId === receiverId) {
return res.status(400).json({ message: "Sender and receiver cannot be the same cat" });
}
if (cleanMessage.length > 2000) {
return res.status(400).json({ message: "Message is too long (maximum 2000 characters)" });
}
const matchCheck = await pool.query(
`
SELECT id
FROM matches
WHERE id = $1
AND ((cat1_id = $2 AND cat2_id = $3) OR (cat1_id = $3 AND cat2_id = $2))
`,
[matchIdNumber, senderId, receiverId]
);
if (matchCheck.rows.length === 0) {
return res.status(403).json({ message: "These cats are not part of this match" });
}
const blockCheck = await pool.query(
`SELECT id FROM chat_blocks WHERE (blocker_cat_id = $1 AND blocked_cat_id = $2) OR (blocker_cat_id = $2 AND blocked_cat_id = $1) LIMIT
1`,
[senderId, receiverId]
);
if (blockCheck.rows.length > 0) {
return res.status(403).json({ message: "Messaging is unavailable because one of these users is blocked" });
}
const result = await pool.query(
`
INSERT INTO messages
(match_id, sender_cat_id, receiver_cat_id, message)
VALUES ($1, $2, $3, $4)
RETURNING *
`,
[matchIdNumber, senderId, receiverId, cleanMessage]
);
const senderResult = await pool.query(
`SELECT name FROM cat_profiles WHERE id = $1`,
[senderId]
);
const senderName = senderResult.rows[0]?.name || "A cat";
await createNotification({
catId: receiverId,
type: "message",
title: "New Message n",
message: `${senderName} sent you a message.`,
relatedCatId: senderId,
relatedMatchId: matchIdNumber
});
res.status(201).json({
message: "Message sent successfully",
data: result.rows[0]
});
} catch (error) {
console.error("Send message error:", error);
res.status(500).json({
message: "Failed to send message",
error: error.message
});
}
}
);
// =====================================================
// GET MESSAGES
// =====================================================
app.get(
"/api/matches/:matchId/messages",
async (req, res) => {
try {
const { matchId } = req.params;
const result = await pool.query(
`
SELECT *
FROM messages
WHERE match_id = $1
ORDER BY created_at ASC
`,
[matchId]
);
res.json({
message: "Messages fetched successfully",
match_id: Number(matchId),
messages: result.rows
});
} catch (error) {
console.error("Get messages error:", error);
res.status(500).json({
message: "Failed to fetch messages",
error: error.message
});
}
}
);
// =====================================================
// MARK MESSAGES AS READ
// =====================================================
app.post(
"/api/matches/:matchId/messages/read",
async (req, res) => {
try {
const { matchId } = req.params;
const { cat_id } = req.body;
const result = await pool.query(
`
UPDATE messages
SET is_read = true
WHERE match_id = $1
AND receiver_cat_id = $2
AND is_read = false
RETURNING *
`,
[matchId, cat_id]
);
res.json({
message:
"Messages marked as read successfully",
match_id: Number(matchId),
marked_read: result.rowCount
});
} catch (error) {
console.error("Mark read error:", error);
res.status(500).json({
message: "Failed to mark messages as read",
error: error.message
});
}
}
);
// =====================================================
// TOTAL UNREAD COUNT
// =====================================================
app.get(
"/api/cats/:catId/unread-count",
async (req, res) => {
try {
const { catId } = req.params;
const result = await pool.query(
`
SELECT COUNT(*) AS unread_count
FROM messages
WHERE receiver_cat_id = $1
AND is_read = false
`,
[catId]
);
res.json({
message:
"Unread message count fetched successfully",
cat_id: Number(catId),
unread_count:
Number(result.rows[0].unread_count)
});
} catch (error) {
console.error("Unread count error:", error);
res.status(500).json({
message:
"Failed to fetch unread count",
error: error.message
});
}
}
);
// =====================================================
// MATCH UNREAD COUNT
// =====================================================
app.get(
"/api/matches/:matchId/unread-count",
async (req, res) => {
try {
const { matchId } = req.params;
const result = await pool.query(
`
SELECT COUNT(*) AS unread_count
FROM messages
WHERE match_id = $1
AND is_read = false
`,
[matchId]
);
res.json({
message:
"Match unread message count fetched successfully",
match_id: Number(matchId),
unread_count:
Number(result.rows[0].unread_count)
});
} catch (error) {
console.error(
"Match unread count error:",
error
);
res.status(500).json({
message:
"Failed to fetch match unread count",
error: error.message
});
}
}
);
// =====================================================
// REQUEST PHONE NUMBER
// =====================================================
app.post("/api/cats/:catId/phone-request", async (req, res) => {
try {
const requesterCatId = Number(req.params.catId);
const requestedCatId = Number(req.body.requested_cat_id);
if (!Number.isInteger(requesterCatId) || requesterCatId <= 0 || !Number.isInteger(requestedCatId) || requestedCatId <= 0 ||
requesterCatId === requestedCatId) {
return res.status(400).json({ message: "Invalid phone request" });
}
const result = await pool.query(
`INSERT INTO phone_requests (requester_cat_id, requested_cat_id) VALUES ($1, $2) ON CONFLICT (requester_cat_id, requested_cat_id) DO
UPDATE SET status = 'pending', created_at = CURRENT_TIMESTAMP RETURNING *`,
[requesterCatId, requestedCatId]
);
const requester = await pool.query(`SELECT name FROM cat_profiles WHERE id = $1`, [requesterCatId]);
const requesterName = requester.rows[0]?.name || "A cat";
await createNotification({
catId: requestedCatId,
type: "phone_request",
title: "Phone number request",
message: `${requesterName} requested your phone number.`,
relatedCatId: requesterCatId
});
res.status(201).json({ message: "Phone number request sent", request: result.rows[0] });
} catch (error) {
console.error("Phone request error:", error);
res.status(500).json({ message: "Failed to request phone number", error: error.message });
}
});
// =====================================================
// REPORT USER
// =====================================================
app.post("/api/cats/:catId/report", async (req, res) => {
try {
const reporterCatId = Number(req.params.catId);
const reportedCatId = Number(req.body.reported_cat_id);
const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
if (!Number.isInteger(reporterCatId) || reporterCatId <= 0 || !Number.isInteger(reportedCatId) || reportedCatId <= 0 || reporterCatId
=== reportedCatId || !reason) {
return res.status(400).json({ message: "Reporter, reported user and reason are required" });
}
const result = await pool.query(
`INSERT INTO chat_reports (reporter_cat_id, reported_cat_id, reason) VALUES ($1, $2, $3) RETURNING id, created_at`,
[reporterCatId, reportedCatId, reason]
);
res.status(201).json({ message: "User reported successfully", report: result.rows[0] });
} catch (error) {
console.error("Report user error:", error);
res.status(500).json({ message: "Failed to report user", error: error.message });
}
});
// =====================================================
// BLOCK USER
// =====================================================
app.post("/api/cats/:catId/block", async (req, res) => {
try {
const blockerCatId = Number(req.params.catId);
const blockedCatId = Number(req.body.blocked_cat_id);
if (!Number.isInteger(blockerCatId) || blockerCatId <= 0 || !Number.isInteger(blockedCatId) || blockedCatId <= 0 || blockerCatId ===
blockedCatId) {
return res.status(400).json({ message: "Invalid block request" });
}
const result = await pool.query(
`INSERT INTO chat_blocks (blocker_cat_id, blocked_cat_id) VALUES ($1, $2) ON CONFLICT (blocker_cat_id, blocked_cat_id) DO NOTHING
RETURNING id`,
[blockerCatId, blockedCatId]
);
res.status(201).json({ message: "User blocked successfully", blocked: true, already_blocked: result.rows.length === 0 });
} catch (error) {
console.error("Block user error:", error);
res.status(500).json({ message: "Failed to block user", error: error.message });
}
});
// =====================================================
// CHAT LIST
// LAST MESSAGE + UNREAD COUNT
// =====================================================
app.get(
"/api/cats/:catId/chat-list",
async (req, res) => {
try {
const { catId } = req.params;
const result = await pool.query(
`
SELECT
m.id AS match_id,
CASE
WHEN m.cat1_id = $1
THEN m.cat2_id
ELSE m.cat1_id
END AS other_cat_id,
cp.name AS other_cat_name,
(
SELECT cph.photo_url
FROM cat_photos cph
WHERE cph.cat_id = cp.id
ORDER BY cph.id ASC
LIMIT 1
) AS other_cat_photo,
cp.last_seen AS other_cat_last_seen,
(cp.last_seen IS NOT NULL AND cp.last_seen >= NOW() - ($2 * INTERVAL '1 second')) AS other_cat_online,
CASE
WHEN cp.last_seen IS NULL THEN 'Last seen unavailable'
WHEN cp.last_seen >= NOW() - ($2 * INTERVAL '1 second') THEN 'Online'
WHEN NOW() - cp.last_seen < INTERVAL '1 minute' THEN 'Last seen just now'
WHEN NOW() - cp.last_seen < INTERVAL '1 hour' THEN 'Last seen ' || FLOOR(EXTRACT(EPOCH FROM (NOW() - cp.last_seen)) / 60)::int || '
min ago'
WHEN NOW() - cp.last_seen < INTERVAL '1 day' THEN 'Last seen ' || FLOOR(EXTRACT(EPOCH FROM (NOW() - cp.last_seen)) / 3600)::int || '
hr ago'
ELSE 'Last seen ' || TO_CHAR(cp.last_seen AT TIME ZONE 'UTC', 'dd Mon yyyy, HH24:MI')
END AS other_cat_last_seen_label,
last_msg.message
AS last_message,
last_msg.created_at
AS last_message_time,
COALESCE(
unread.unread_count,
0
) AS unread_count
FROM matches m
JOIN cat_profiles cp
ON cp.id = CASE
WHEN m.cat1_id = $1
THEN m.cat2_id
ELSE m.cat1_id
END
LEFT JOIN LATERAL (
SELECT
message,
created_at
FROM messages
WHERE match_id = m.id
ORDER BY created_at DESC
LIMIT 1
) last_msg
ON true
LEFT JOIN LATERAL (
SELECT COUNT(*) AS unread_count
FROM messages
WHERE match_id = m.id
AND receiver_cat_id = $1
AND is_read = false
) unread
ON true
WHERE
(m.cat1_id = $1 OR m.cat2_id = $1)
AND NOT EXISTS (
SELECT 1 FROM chat_blocks cb
WHERE (cb.blocker_cat_id = $1 AND cb.blocked_cat_id = cp.id)
OR (cb.blocker_cat_id = cp.id AND cb.blocked_cat_id = $1)
)
ORDER BY
last_msg.created_at DESC NULLS LAST,
m.id DESC
`,
[catId, PRESENCE_ONLINE_WINDOW_SECONDS]
);
res.json({
message:
"Chat list fetched successfully",
cat_id:
Number(catId),
chats:
result.rows
});
} catch (error) {
console.error("Chat list error:", error);
res.status(500).json({
message:
"Failed to fetch chat list",
error: error.message
});
}
}
);
// =====================================================
// USER PRESENCE
// HEARTBEAT + ONLINE/OFFLINE + LAST SEEN
// =====================================================
app.post("/api/cats/:catId/presence", async (req, res) => {
try {
const catId = Number(req.params.catId);
const { status } = req.body || {};
if (!Number.isInteger(catId) || catId <= 0) return res.status(400).json({ message: "Invalid cat ID" });
if (status !== "online" && status !== "offline") return res.status(400).json({ message: "Presence status must be online or offline"
});
const result = await pool.query(status === "online" ? `UPDATE cat_profiles SET last_seen = NOW() WHERE id = $1 RETURNING id,
last_seen` : `SELECT id, last_seen FROM cat_profiles WHERE id = $1`, [catId]);
if (result.rows.length === 0) return res.status(404).json({ message: "Cat not found" });
res.json({ message: "Presence updated successfully", cat_id: catId, status, last_seen: result.rows[0].last_seen });
} catch (error) {
console.error("Presence update error:", error);
res.status(500).json({ message: "Failed to update presence", error: error.message });
}
});
app.post("/api/cats/:catId/presence/heartbeat", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) return res.status(400).json({ message: "Invalid cat ID" });
const result = await pool.query(`UPDATE cat_profiles SET last_seen = NOW() WHERE id = $1 RETURNING id, last_seen`, [catId]);
if (result.rows.length === 0) return res.status(404).json({ message: "Cat not found" });
res.json({ message: "Presence heartbeat recorded", cat_id: catId, last_seen: result.rows[0].last_seen });
} catch (error) {
console.error("Presence heartbeat error:", error);
res.status(500).json({ message: "Failed to record presence heartbeat", error: error.message });
}
});
app.get("/api/cats/:catId/presence", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) return res.status(400).json({ message: "Invalid cat ID" });
const result = await pool.query(`SELECT id, last_seen, (last_seen IS NOT NULL AND last_seen >= NOW() - ($2 * INTERVAL '1 second')) AS
online, CASE WHEN last_seen IS NULL THEN 'Last seen unavailable' WHEN last_seen >= NOW() - ($2 * INTERVAL '1 second') THEN 'Online'
WHEN NOW() - last_seen < INTERVAL '1 minute' THEN 'Last seen just now' WHEN NOW() - last_seen < INTERVAL '1 hour' THEN 'Last seen ' ||
FLOOR(EXTRACT(EPOCH FROM (NOW() - last_seen)) / 60)::int || ' min ago' WHEN NOW() - last_seen < INTERVAL '1 day' THEN 'Last seen ' ||
FLOOR(EXTRACT(EPOCH FROM (NOW() - last_seen)) / 3600)::int || ' hr ago' ELSE 'Last seen ' || TO_CHAR(last_seen AT TIME ZONE 'UTC', 'dd
Mon yyyy, HH24:MI') END AS last_seen_label FROM cat_profiles WHERE id = $1`, [catId, PRESENCE_ONLINE_WINDOW_SECONDS]);
if (result.rows.length === 0) return res.status(404).json({ message: "Cat not found" });
res.json({ message: "Presence fetched successfully", presence: result.rows[0] });
} catch (error) {
console.error("Presence fetch error:", error);
res.status(500).json({ message: "Failed to fetch presence", error: error.message });
}
});
// =====================================================
// NOTIFICATIONS
// =====================================================
app.get("/api/cats/:catId/notifications", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
const result = await pool.query(
`SELECT id, cat_id, type, title, message, related_cat_id, related_match_id, is_read, created_at
FROM notifications
WHERE cat_id = $1
ORDER BY created_at DESC, id DESC
LIMIT $2`,
[catId, limit]
);
res.json({
message: "Notifications fetched successfully",
cat_id: catId,
notifications: result.rows
});
} catch (error) {
console.error("Get notifications error:", error);
res.status(500).json({ message: "Failed to fetch notifications", error: error.message });
}
});
app.get("/api/cats/:catId/notifications/unread-count", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
const result = await pool.query(
`SELECT COUNT(*) AS unread_count
FROM notifications
WHERE cat_id = $1 AND is_read = false`,
[catId]
);
res.json({
unread_count: Number(result.rows[0].unread_count)
});
} catch (error) {
console.error("Notification unread count error:", error);
res.status(500).json({ message: "Failed to fetch notification unread count", error: error.message });
}
});
app.post("/api/cats/:catId/notifications/:notificationId/read", async (req, res) => {
try {
const catId = Number(req.params.catId);
const notificationId = Number(req.params.notificationId);
if (!Number.isInteger(catId) || catId <= 0 || !Number.isInteger(notificationId) || notificationId <= 0) {
return res.status(400).json({ message: "Invalid cat ID or notification ID" });
}
const result = await pool.query(
`UPDATE notifications
SET is_read = true
WHERE id = $1 AND cat_id = $2
RETURNING *`,
[notificationId, catId]
);
if (result.rows.length === 0) {
return res.status(404).json({ message: "Notification not found" });
}
res.json({ message: "Notification marked as read", notification: result.rows[0] });
} catch (error) {
console.error("Mark notification read error:", error);
res.status(500).json({ message: "Failed to mark notification as read", error: error.message });
}
});
app.post("/api/cats/:catId/notifications/read-all", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
const result = await pool.query(
`UPDATE notifications
SET is_read = true
WHERE cat_id = $1 AND is_read = false`,
[catId]
);
res.json({ message: "All notifications marked as read", marked_read: result.rowCount });
} catch (error) {
console.error("Mark all notifications read error:", error);
res.status(500).json({ message: "Failed to mark all notifications as read", error: error.message });
}
});
app.delete("/api/cats/:catId/notifications/:notificationId", async (req, res) => {
try {
const catId = Number(req.params.catId);
const notificationId = Number(req.params.notificationId);
if (!Number.isInteger(catId) || catId <= 0 || !Number.isInteger(notificationId) || notificationId <= 0) {
return res.status(400).json({ message: "Invalid cat ID or notification ID" });
}
const result = await pool.query(
`DELETE FROM notifications
WHERE id = $1 AND cat_id = $2
RETURNING id`,
[notificationId, catId]
);
if (result.rows.length === 0) {
return res.status(404).json({ message: "Notification not found" });
}
res.json({ message: "Notification deleted successfully", notification_id: notificationId });
} catch (error) {
console.error("Delete notification error:", error);
res.status(500).json({ message: "Failed to delete notification", error: error.message });
}
});
// =====================================================
// DISTANCE RANGE OPTIONS
// =====================================================
app.get("/api/distance-ranges", (req, res) => {
res.json({
message:
"Distance ranges fetched successfully",
ranges: [
{
value: 1,
label: "1 km"
},
{
value: 5,
label: "5 km"
},
{
value: 10,
label: "10 km"
},
{
value: 25,
label: "25 km"
},
{
value: 50,
label: "50 km"
},
{
value: 100,
label: "100 km"
}
]
});
});
// =====================================================
// ADOPTION SYSTEM
// Uses the existing PostgreSQL tables created separately.
// No adoption table/schema creation is performed here.
// =====================================================
app.get("/api/adoptions", async (req, res) => {
try {
const catId = req.query.cat_id !== undefined ? Number(req.query.cat_id) : null;
const maxDistance = req.query.max_distance !== undefined ? Number(req.query.max_distance) : null;
const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
if (catId !== null && (!Number.isInteger(catId) || catId <= 0)) {
return res.status(400).json({ message: "Invalid cat_id" });
}
if (maxDistance !== null && (!Number.isFinite(maxDistance) || maxDistance < 0)) {
return res.status(400).json({ message: "max_distance must be a valid non-negative number" });
}
let referenceCat = null;
if (catId !== null) {
const referenceResult = await pool.query(
`SELECT id, latitude, longitude FROM cat_profiles WHERE id = $1`,
[catId]
);
if (referenceResult.rows.length === 0) {
return res.status(404).json({ message: "Reference cat not found" });
}
referenceCat = referenceResult.rows[0];
}
const result = await pool.query(
`SELECT
cp.*,
COALESCE(
json_agg(
json_build_object(
'id', cph.id,
'photo_url', cph.photo_url
)
)
FILTER (WHERE cph.id IS NOT NULL),
'[]'
) AS photos
FROM cat_profiles cp
LEFT JOIN cat_photos cph ON cp.id = cph.cat_id
WHERE cp.adoption_intent = 'offer'
AND ($1::integer IS NULL OR cp.id <> $1)
AND (
$2 = ''
OR LOWER(COALESCE(cp.name, '')) LIKE LOWER('%' || $2 || '%')
OR LOWER(COALESCE(cp.breed, '')) LIKE LOWER('%' || $2 || '%')
OR LOWER(COALESCE(cp.bio, '')) LIKE LOWER('%' || $2 || '%')
)
GROUP BY cp.id
ORDER BY cp.id DESC`,
[catId, search]
);
const toRadians = (degrees) => degrees * (Math.PI / 180);
const R = 6371;
let cats = result.rows.map((cat) => {
let distance_km = null;
if (
referenceCat &&
referenceCat.latitude !== null &&
referenceCat.longitude !== null &&
cat.latitude !== null &&
cat.longitude !== null
) {
const lat1 = toRadians(Number(referenceCat.latitude));
const lat2 = toRadians(Number(cat.latitude));
const deltaLat = toRadians(Number(cat.latitude) - Number(referenceCat.latitude));
const deltaLon = toRadians(Number(cat.longitude) - Number(referenceCat.longitude));
const a =
Math.sin(deltaLat / 2) ** 2 +
Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
const c = Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
distance_km = Number((R * c).toFixed(2));
}
return { ...cat, distance_km };
});
if (maxDistance !== null) {
cats = cats.filter((cat) => cat.distance_km !== null && cat.distance_km <= maxDistance);
}
cats.sort((a, b) => {
if (a.distance_km === null) return 1;
if (b.distance_km === null) return -1;
return a.distance_km - b.distance_km;
});
res.json({
message: "Adoption cats fetched successfully",
reference_cat_id: catId,
max_distance_km: maxDistance,
search,
total_cats: cats.length,
cats
});
} catch (error) {
console.error("Get adoption cats error:", error);
res.status(500).json({ message: "Failed to fetch adoption cats", error: error.message });
}
});
app.get("/api/adoptions/:catId", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
const result = await pool.query(
`SELECT
cp.*,
COALESCE(
json_agg(
json_build_object(
'id', cph.id,
'photo_url', cph.photo_url
)
)
FILTER (WHERE cph.id IS NOT NULL),
'[]'
) AS photos
FROM cat_profiles cp
LEFT JOIN cat_photos cph ON cp.id = cph.cat_id
WHERE cp.id = $1 AND cp.adoption_intent = 'offer'
GROUP BY cp.id`,
[catId]
);
if (result.rows.length === 0) {
return res.status(404).json({ message: "Adoption listing not found" });
}
res.json({ message: "Adoption listing fetched successfully", cat: result.rows[0] });
} catch (error) {
console.error("Get adoption listing error:", error);
res.status(500).json({ message: "Failed to fetch adoption listing", error: error.message });
}
});
app.put("/api/cats/:catId/adoption-settings", async (req, res) => {
try {
const catId = Number(req.params.catId);
const adoptionIntent = typeof req.body?.adoption_intent === "string"
? req.body.adoption_intent.trim().toLowerCase()
: "";
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
if (!["none", "adopt", "offer"].includes(adoptionIntent)) {
return res.status(400).json({
message: "adoption_intent must be none, adopt, or offer"
});
}
const result = await pool.query(
`UPDATE cat_profiles
SET adoption_intent = $1
WHERE id = $2
RETURNING id, name, looking_for, adoption_intent`,
[adoptionIntent, catId]
);
if (result.rows.length === 0) {
return res.status(404).json({ message: "Cat not found" });
}
res.json({ message: "Adoption settings updated successfully", cat: result.rows[0] });
} catch (error) {
console.error("Adoption settings error:", error);
res.status(500).json({ message: "Failed to update adoption settings", error: error.message });
}
});
app.post("/api/adoptions/:catId/requests", async (req, res) => {
try {
const catId = Number(req.params.catId);
const adopterCatId = Number(req.body?.adopter_cat_id);
const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
if (!Number.isInteger(catId) || catId <= 0 || !Number.isInteger(adopterCatId) || adopterCatId <= 0) {
return res.status(400).json({ message: "Valid cat ID and adopter cat ID are required" });
}
if (catId === adopterCatId) {
return res.status(400).json({ message: "A cat cannot submit an adoption request to itself" });
}
if (message.length > 1000) {
return res.status(400).json({ message: "Adoption message is too long (maximum 1000 characters)" });
}
const listing = await pool.query(
`SELECT id, name, adoption_intent FROM cat_profiles WHERE id = $1`,
[catId]
);
if (listing.rows.length === 0) {
return res.status(404).json({ message: "Adoption listing not found" });
}
if (listing.rows[0].adoption_intent !== "offer") {
return res.status(400).json({ message: "This cat is not currently available for adoption" });
}
const adopter = await pool.query(
`SELECT id, name, adoption_intent FROM cat_profiles WHERE id = $1`,
[adopterCatId]
);
if (adopter.rows.length === 0) {
return res.status(404).json({ message: "Adopter cat not found" });
}
const existing = await pool.query(
`SELECT id, status FROM adoption_requests
WHERE cat_id = $1 AND adopter_cat_id = $2`,
[catId, adopterCatId]
);
if (existing.rows.length > 0 && existing.rows[0].status === "pending") {
return res.status(409).json({ message: "Adoption request is already pending", request: existing.rows[0] });
}
const requestResult = await pool.query(
`INSERT INTO adoption_requests
(cat_id, adopter_cat_id, message, status, created_at, updated_at)
VALUES ($1, $2, $3, 'pending', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT (cat_id, adopter_cat_id)
DO UPDATE SET
message = EXCLUDED.message,
status = 'pending',
updated_at = CURRENT_TIMESTAMP
RETURNING *`,
[catId, adopterCatId, message || null]
);
await createNotification({
catId,
type: "adoption_request",
title: "New Adoption Request",
message: `${adopter.rows[0].name || "Someone"} wants to adopt ${listing.rows[0].name || "your cat"}.`,
relatedCatId: adopterCatId
});
res.status(201).json({
message: "Adoption request sent successfully",
request: requestResult.rows[0]
});
} catch (error) {
console.error("Create adoption request error:", error);
res.status(500).json({ message: "Failed to send adoption request", error: error.message });
}
});
app.get("/api/cats/:catId/adoption-requests", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
const result = await pool.query(
`SELECT
ar.id,
ar.cat_id,
ar.adopter_cat_id,
ar.message,
ar.status,
ar.created_at,
ar.updated_at,
ac.name AS adopter_cat_name,
ac.age AS adopter_cat_age,
ac.breed AS adopter_cat_breed,
ac.gender AS adopter_cat_gender,
ac.bio AS adopter_cat_bio,
(
SELECT cph.photo_url
FROM cat_photos cph
WHERE cph.cat_id = ac.id
ORDER BY cph.id ASC
LIMIT 1
) AS adopter_cat_photo
FROM adoption_requests ar
JOIN cat_profiles ac ON ac.id = ar.adopter_cat_id
WHERE ar.cat_id = $1
ORDER BY ar.created_at DESC, ar.id DESC`,
[catId]
);
res.json({
message: "Adoption requests fetched successfully",
cat_id: catId,
total_requests: result.rows.length,
requests: result.rows
});
} catch (error) {
console.error("Get adoption requests error:", error);
res.status(500).json({ message: "Failed to fetch adoption requests", error: error.message });
}
});
app.get("/api/cats/:catId/adoption-requests/sent", async (req, res) => {
try {
const catId = Number(req.params.catId);
if (!Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Invalid cat ID" });
}
const result = await pool.query(
`SELECT
ar.id,
ar.cat_id,
ar.adopter_cat_id,
ar.message,
ar.status,
ar.created_at,
ar.updated_at,
cp.name AS cat_name,
cp.age AS cat_age,
cp.breed AS cat_breed,
cp.gender AS cat_gender,
cp.bio AS cat_bio,
(
SELECT cph.photo_url
FROM cat_photos cph
WHERE cph.cat_id = cp.id
ORDER BY cph.id ASC
LIMIT 1
) AS cat_photo
FROM adoption_requests ar
JOIN cat_profiles cp ON cp.id = ar.cat_id
WHERE ar.adopter_cat_id = $1
ORDER BY ar.created_at DESC, ar.id DESC`,
[catId]
);
res.json({
message: "Sent adoption requests fetched successfully",
cat_id: catId,
total_requests: result.rows.length,
requests: result.rows
});
} catch (error) {
console.error("Get sent adoption requests error:", error);
res.status(500).json({ message: "Failed to fetch sent adoption requests", error: error.message });
}
});
app.patch("/api/adoption-requests/:requestId", async (req, res) => {
try {
const requestId = Number(req.params.requestId);
const catId = Number(req.body?.cat_id);
const status = typeof req.body?.status === "string" ? req.body.status.trim().toLowerCase() : "";
if (!Number.isInteger(requestId) || requestId <= 0 || !Number.isInteger(catId) || catId <= 0) {
return res.status(400).json({ message: "Valid request ID and cat ID are required" });
}
if (!["accepted", "rejected", "cancelled"].includes(status)) {
return res.status(400).json({ message: "Invalid adoption request status" });
}
const requestResult = await pool.query(
`SELECT ar.*, cp.name AS cat_name, cp.adoption_intent
FROM adoption_requests ar
JOIN cat_profiles cp ON cp.id = ar.cat_id
WHERE ar.id = $1 AND ar.cat_id = $2`,
[requestId, catId]
);
if (requestResult.rows.length === 0) {
return res.status(404).json({ message: "Adoption request not found" });
}
const request = requestResult.rows[0];
if (request.status !== "pending") {
return res.status(400).json({ message: `Adoption request is already ${request.status}` });
}
const updated = await pool.query(
`UPDATE adoption_requests
SET status = $1, updated_at = CURRENT_TIMESTAMP
WHERE id = $2
RETURNING *`,
[status, requestId]
);
const notificationMessage = status === "accepted"
? `${request.cat_name || "The cat owner"} accepted your adoption request.`
: status === "rejected"
? `${request.cat_name || "The cat owner"} rejected your adoption request.`
: "Your adoption request was cancelled.";
await createNotification({
catId: request.adopter_cat_id,
type: `adoption_request_${status}`,
title: `Adoption Request ${status.charAt(0).toUpperCase() + status.slice(1)}`,
message: notificationMessage,
relatedCatId: request.cat_id
});
res.json({
message: `Adoption request ${status} successfully`,
request: updated.rows[0]
});
} catch (error) {
console.error("Update adoption request error:", error);
res.status(500).json({ message: "Failed to update adoption request", error: error.message });
}
});
// =====================================================
// FORGOT PASSWORD + OTP RESET
// Uses the password_reset_otps table created manually in PostgreSQL.
// =====================================================
const RESET_OTP_EXPIRY_MINUTES = 10;
const RESET_TOKEN_EXPIRY_MINUTES = 10;
const RESET_MAX_ATTEMPTS = 5;
function generateResetOtp() {
const value = crypto.randomInt(100000, 1000000);
return String(value);
}
function hashResetValue(value) {
return crypto
.createHash("sha256")
.update(String(value))
.digest("hex");
}
function isValidEmail(email) {
return typeof email === "string" &&
/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}
// SEND OTP
app.post("/api/forgot-password", async (req, res) => {
try {
const email = typeof req.body?.email === "string"
? req.body.email.trim().toLowerCase()
: "";
if (!isValidEmail(email)) {
return res.status(400).json({
message: "Please enter a valid email address"
});
}
const userResult = await pool.query(
"SELECT id, name, email FROM users WHERE LOWER(email) = $1",
[email]
);
// Do not reveal whether an email is registered.
if (userResult.rows.length === 0) {
return res.json({
message: "If an account exists for this email, a verification code has been sent."
});
}
const user = userResult.rows[0];
const otp = generateResetOtp();
const otpHash = hashResetValue(otp);
// Invalidate older unused reset records for this user.
await pool.query(
`UPDATE password_reset_otps
SET used_at = CURRENT_TIMESTAMP
WHERE user_id = $1
AND used_at IS NULL
AND reset_token_hash IS NULL`,
[user.id]
);
await pool.query(
`INSERT INTO password_reset_otps
(user_id, email, otp_hash, expires_at, attempts)
VALUES ($1, $2, $3, CURRENT_TIMESTAMP + ($4 * INTERVAL '1 minute'), 0)`,
[user.id, user.email, otpHash, RESET_OTP_EXPIRY_MINUTES]
);
const fromEmail = process.env.RESEND_FROM_EMAIL || "onboarding@resend.dev";
const { error: resendError } = await resend.emails.send({
from: fromEmail,
to: [user.email],
subject: "PurrFect Password Reset Code",
html: `
<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;">
<h2>PurrFect Password Reset</h2>
<p>Hello ${String(user.name || "there").replace(/[<>&"]/g, "")},</p>
<p>Use this verification code to reset your PurrFect password:</p>
<div style="font-size:32px;font-weight:700;letter-spacing:8px;margin:24px 0;">
${otp}
</div>
<p>This code expires in ${RESET_OTP_EXPIRY_MINUTES} minutes.</p>
<p>If you did not request a password reset, you can ignore this email.</p>
</div>
`
});
if (resendError) {
console.error("Resend forgot-password error:", resendError);
return res.status(500).json({
message: "Unable to send verification email"
});
}
res.json({
message: "If an account exists for this email, a verification code has been sent."
});
} catch (error) {
console.error("Forgot password error:", error);
res.status(500).json({
message: "Failed to start password reset"
});
}
});
// VERIFY OTP
app.post("/api/verify-reset-otp", async (req, res) => {
try {
const email = typeof req.body?.email === "string"
? req.body.email.trim().toLowerCase()
: "";
const otp = typeof req.body?.otp === "string"
? req.body.otp.trim()
: "";
if (!isValidEmail(email) || !/^\d{6}$/.test(otp)) {
return res.status(400).json({
message: "Valid email and 6-digit OTP are required"
});
}
const result = await pool.query(
`SELECT *
FROM password_reset_otps
WHERE LOWER(email) = $1
AND used_at IS NULL
AND verified_at IS NULL
AND expires_at > CURRENT_TIMESTAMP
ORDER BY created_at DESC, id DESC
LIMIT 1`,
[email]
);
if (result.rows.length === 0) {
return res.status(400).json({
message: "Invalid or expired verification code"
});
}
const resetRecord = result.rows[0];
if (Number(resetRecord.attempts) >= RESET_MAX_ATTEMPTS) {
return res.status(429).json({
message: "Too many incorrect attempts. Please request a new code."
});
}
const otpMatches = hashResetValue(otp) === resetRecord.otp_hash;
if (!otpMatches) {
await pool.query(
`UPDATE password_reset_otps
SET attempts = attempts + 1
WHERE id = $1`,
[resetRecord.id]
);
return res.status(400).json({
message: "Invalid or expired verification code"
});
}
const resetToken = crypto.randomBytes(32).toString("hex");
const resetTokenHash = hashResetValue(resetToken);
await pool.query(
`UPDATE password_reset_otps
SET verified_at = CURRENT_TIMESTAMP,
reset_token_hash = $1,
reset_token_expires_at = CURRENT_TIMESTAMP + ($2 * INTERVAL '1 minute')
WHERE id = $3`,
[resetTokenHash, RESET_TOKEN_EXPIRY_MINUTES, resetRecord.id]
);
res.json({
message: "OTP verified successfully",
reset_token: resetToken
});
} catch (error) {
console.error("Verify reset OTP error:", error);
res.status(500).json({
message: "Failed to verify reset code"
});
}
});
// RESET PASSWORD
app.post("/api/reset-password", async (req, res) => {
try {
const email = typeof req.body?.email === "string"
? req.body.email.trim().toLowerCase()
: "";
const resetToken = typeof req.body?.reset_token === "string"
? req.body.reset_token.trim()
: "";
const newPassword = typeof req.body?.new_password === "string"
? req.body.new_password
: "";
if (!isValidEmail(email) || !resetToken || !newPassword) {
return res.status(400).json({
message: "Email, reset token and new password are required"
});
}
if (newPassword.length < 8) {
return res.status(400).json({
message: "New password must be at least 8 characters"
});
}
const resetTokenHash = hashResetValue(resetToken);
const resetResult = await pool.query(
`SELECT *
FROM password_reset_otps
WHERE LOWER(email) = $1
AND reset_token_hash = $2
AND verified_at IS NOT NULL
AND used_at IS NULL
AND reset_token_expires_at > CURRENT_TIMESTAMP
ORDER BY created_at DESC, id DESC
LIMIT 1`,
[email, resetTokenHash]
);
if (resetResult.rows.length === 0) {
return res.status(400).json({
message: "Invalid or expired reset session"
});
}
const resetRecord = resetResult.rows[0];
const passwordHash = await bcrypt.hash(newPassword, 10);
const userResult = await pool.query(
`UPDATE users
SET password_hash = $1
WHERE id = $2
RETURNING id, name, email`,
[passwordHash, resetRecord.user_id]
);
if (userResult.rows.length === 0) {
return res.status(404).json({
message: "User account not found"
});
}
await pool.query(
`UPDATE password_reset_otps
SET used_at = CURRENT_TIMESTAMP
WHERE id = $1`,
[resetRecord.id]
);
res.json({
message: "Password reset successfully"
});
} catch (error) {
console.error("Reset password error:", error);
res.status(500).json({
message: "Failed to reset password"
});
}
});
// =====================================================
// SERVER START
// =====================================================
Promise.all([ensureNotificationSchema(), ensurePresenceSchema(), ensureCommunicationSchema()]).finally(() => {
app.listen(PORT, "0.0.0.0", () => {
console.log(`Server running on http://0.0.0.0:${PORT}`);
});
});