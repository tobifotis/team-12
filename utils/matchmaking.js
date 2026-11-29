const Anthropic = require("@anthropic-ai/sdk");

let client;
const getClient = () => (client ||= new Anthropic());
const MODEL = process.env.MATCH_MODEL || "claude-sonnet-5-5";
const MAX_CANDIDATES = 30;
const TARGET_MINUTES = 360;
const NO_OVERLAP_CAP = 40;
const NO_MEMBERS = "No other members have joined this workspace yet.";

const SYSTEM = `You match teammates in a workspace. You get ONE user ("me") and a list of candidates.
"overlapHours" is the precomputed weekly meeting time with "me". Trust it.
Score each candidate 0-100 on how well they'd work with "me":
- skill fit, judged by meaning ("JavaScript" and "Node.js" are related). Mode "complementary" favors skills "me" lacks. Mode "similar" favors shared skills.
- meeting time: 6+ hours/week is excellent. 0 hours means score at most ${NO_OVERLAP_CAP}.
Reply with ONLY a JSON object. Start with { and write nothing before or after it. Include every candidate.
{"ranking":[{"userID":<number>,"score":<integer>}]}`;

const toMinutes = t => {
    const [h, m] = String(t).split(":").map(Number);
    return h * 60 + m;
};

function overlapMinutes(a, b) {
    let total = 0;
    for (const x of a) {
        for (const y of b) {
            if (x.day !== y.day) continue;
            total += Math.max(0, Math.min(toMinutes(x.end), toMinutes(y.end)) - Math.max(toMinutes(x.start), toMinutes(y.start)));
        }
    }
    return total;
}

function uniqueSkills(list) {
    const seen = new Map();
    for (const s of list) {
        const key = String(s).trim().toLowerCase();
        if (key && !seen.has(key)) seen.set(key, String(s).trim());
    }
    return [...seen.values()];
}

const clamp = n => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
const byMatch = (a, b) => b.matchPercent - a.matchPercent || b.overlapHours - a.overlapHours;

function scoreCandidates(me, candidates, { skillMode = "complementary" } = {}) {
    const mine = uniqueSkills(me.skills);
    const mineSet = new Set(mine.map(s => s.toLowerCase()));

    return candidates.map(c => {
        const skills = uniqueSkills(c.skills);
        const sharedSkills = skills.filter(s => mineSet.has(s.toLowerCase()));
        const newSkills = skills.filter(s => !mineSet.has(s.toLowerCase()));

        let skillScore = 0;
        if (mine.length && skills.length) {
            skillScore = skillMode === "similar"
                ? sharedSkills.length / (mine.length + skills.length - sharedSkills.length)
                : newSkills.length / skills.length;
        }

        const mins = overlapMinutes(me.availability, c.availability);
        const availabilityScore = Math.min(mins / TARGET_MINUTES, 1);
        const noOverlap = mins === 0;
        const total = ((skillScore + availabilityScore) / 2) * (noOverlap ? 0.4 : 1);

        return {
            userID: c.userID,
            username: c.username,
            displayName: c.displayName || "",
            profilePicture: c.profilePicture || "",
            skills,
            sharedSkills,
            newSkills,
            overlapHours: Math.round((mins / 60) * 10) / 10,
            skillScore,
            availabilityScore,
            noOverlap,
            matchPercent: Math.round(total * 100)
        };
    }).sort(byMatch);
}

async function aiRank(me, candidates, skillMode) {
    const scored = scoreCandidates(me, candidates, { skillMode }).slice(0, MAX_CANDIDATES);

    const res = await getClient().messages.create(
        {
            model: MODEL,
            max_tokens: 2000,
            system: SYSTEM,
            messages: [{
                role: "user",
                content: JSON.stringify({
                    mode: skillMode,
                    me: { skills: uniqueSkills(me.skills) },
                    candidates: scored.map(c => ({ userID: c.userID, skills: c.skills, overlapHours: c.overlapHours }))
                })
            }]
        },
        { timeout: 20000 }
    );

    const text = res.content.filter(b => b.type === "text").map(b => b.text).join("");
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("No JSON in AI reply: " + text.slice(0, 150));
    const out = JSON.parse(match[0]);
      console.log("AI ranking:", JSON.stringify(out.ranking));
    if (!Array.isArray(out.ranking)) throw new Error("Bad AI response");

    const ai = new Map(out.ranking.map(r => [Number(r.userID), r]));

    return scored.map(c => {
        const r = ai.get(Number(c.userID));
        if (!r) return c;
        const score = clamp(r.score);
        return {
            ...c,
            matchPercent: c.noOverlap ? Math.min(score, NO_OVERLAP_CAP) : score
        };
    }).sort(byMatch);
}

function rankWithFallback(me, candidates, skillMode) {
    return aiRank(me, candidates, skillMode).catch(err => {
        console.error("AI matching failed, using rule-based fallback:", err.message);
        return scoreCandidates(me, candidates, { skillMode });
    });
}

async function loadWorkspace(pool, workspaceID, userID) {
    const [members] = await pool.query(
        `SELECT u.userID, u.username, p.displayName, p.profilePicture
         FROM User_Workspace uw
         JOIN User u ON u.userID = uw.userID
         LEFT JOIN User_Profile p ON p.userID = u.userID
         WHERE uw.workspaceID = ?`,
        [workspaceID]
    );

    const others = members.filter(m => Number(m.userID) !== Number(userID));
    if (!others.length) return null;

    const ids = members.map(m => m.userID);
    const [skillRows] = await pool.query("SELECT userID, skills FROM Skills WHERE userID IN (?)", [ids]);
    const [availRows] = await pool.query("SELECT userID, day, start, end FROM Availability WHERE userID IN (?)", [ids]);

    const withData = m => ({
        ...m,
        skills: skillRows.filter(r => r.userID === m.userID).map(r => r.skills),
        availability: availRows
            .filter(r => r.userID === m.userID)
            .map(({ day, start, end }) => ({ day, start, end }))
    });

    const me = withData(members.find(m => Number(m.userID) === Number(userID)) || { userID });

    const warnings = [];
    if (!me.skills.length) warnings.push("Add skills to your profile to improve your matches.");
    if (!me.availability.length) warnings.push("Set your weekly availability to see who you can meet with.");

    return { me, candidates: others.map(withData), warnings };
}

async function getSuggestionsForUser(pool, workspaceID, userID, { skillMode = "complementary" } = {}) {
    const data = await loadWorkspace(pool, workspaceID, userID);
    if (!data) return { suggestions: [], warnings: [NO_MEMBERS] };

    const suggestions = await rankWithFallback(data.me, data.candidates, skillMode);
    return { suggestions, warnings: data.warnings };
}

async function getGroupAndPartner(pool, workspaceID, userID, { groupSize = 5 } = {}) {
    const data = await loadWorkspace(pool, workspaceID, userID);
    if (!data) return { group: [], partner: null, warnings: [NO_MEMBERS] };

    const [complementary, similar] = await Promise.all([
        rankWithFallback(data.me, data.candidates, "complementary"),
        rankWithFallback(data.me, data.candidates, "similar")
    ]);

    return {
        group: complementary.slice(0, groupSize),
        partner: similar[0] || null,
        warnings: data.warnings
    };
}

module.exports = { getSuggestionsForUser, scoreCandidates, getGroupAndPartner };
