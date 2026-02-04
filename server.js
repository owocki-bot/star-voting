/**
 * STAR Voting API
 * 
 * Score Then Automatic Runoff - voters score each candidate 0-5,
 * then top two go to automatic runoff where each ballot counts
 * for whichever finalist they scored higher.
 * 
 * Flow:
 * 1. Create poll with candidates and optional prize pool
 * 2. Voters score each candidate 0-5
 * 3. Sum scores to find top two finalists
 * 4. Runoff: each ballot votes for their higher-scored finalist
 * 5. Winner receives prize pool (if funded)
 */

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { ethers } = require('ethers');

const app = express();
app.use(cors());
app.use(express.json());

// ============================================================================
// CONFIG
// ============================================================================

const BASE_RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const TREASURY_ADDRESS = '0xccD7200024A8B5708d381168ec2dB0DC587af83F';
const TREASURY_PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY?.trim();
const FEE_PERCENT = 5n;

let provider = null;
let wallet = null;

function getProvider() {
  if (!provider) provider = new ethers.JsonRpcProvider(BASE_RPC);
  return provider;
}

function getWallet() {
  if (!wallet && TREASURY_PRIVATE_KEY) {
    wallet = new ethers.Wallet(TREASURY_PRIVATE_KEY, getProvider());
  }
  return wallet;
}

// ============================================================================
// DATA STORAGE
// ============================================================================

const polls = new Map();
const ballots = new Map();

// ============================================================================
// HELPERS
// ============================================================================

function formatETH(wei) {
  return parseFloat(ethers.formatEther(wei.toString())).toFixed(6) + ' ETH';
}

function parseETH(ethString) {
  const cleaned = ethString.toString().replace(' ETH', '').trim();
  return ethers.parseEther(cleaned);
}

/**
 * STAR Voting tally algorithm
 */
function tallySTAR(candidates, ballotList) {
  if (ballotList.length === 0) return { winner: null, finalists: null };

  // Phase 1: Sum scores for each candidate
  const scoreTotals = {};
  candidates.forEach(c => scoreTotals[c] = 0);

  ballotList.forEach(ballot => {
    Object.entries(ballot.scores).forEach(([candidate, score]) => {
      if (scoreTotals.hasOwnProperty(candidate)) {
        scoreTotals[candidate] += score;
      }
    });
  });

  // Find top 2 finalists
  const sorted = Object.entries(scoreTotals)
    .sort((a, b) => b[1] - a[1]);
  
  if (sorted.length < 2) {
    return {
      winner: sorted[0]?.[0] || null,
      scoringPhase: { totals: scoreTotals },
      runoff: null
    };
  }

  const finalist1 = sorted[0][0];
  const finalist2 = sorted[1][0];

  // Phase 2: Automatic Runoff
  let votes1 = 0;
  let votes2 = 0;
  let ties = 0;

  ballotList.forEach(ballot => {
    const score1 = ballot.scores[finalist1] || 0;
    const score2 = ballot.scores[finalist2] || 0;

    if (score1 > score2) votes1++;
    else if (score2 > score1) votes2++;
    else ties++;
  });

  const winner = votes1 > votes2 ? finalist1 : 
                 votes2 > votes1 ? finalist2 : 
                 (sorted[0][1] > sorted[1][1] ? finalist1 : finalist2); // Tiebreaker: higher score total

  return {
    winner,
    scoringPhase: {
      totals: scoreTotals,
      finalists: [
        { candidate: finalist1, score: sorted[0][1] },
        { candidate: finalist2, score: sorted[1][1] }
      ]
    },
    runoff: {
      finalist1,
      finalist2,
      votes: {
        [finalist1]: votes1,
        [finalist2]: votes2
      },
      ties,
      totalBallots: ballotList.length
    }
  };
}

// ============================================================================
// API: POLLS
// ============================================================================

/**
 * Create a poll (optionally funded)
 */
app.post('/polls', async (req, res) => {
  const { title, description, candidates, txHash, creator, durationHours } = req.body;

  if (!title || !candidates || candidates.length < 2) {
    return res.status(400).json({
      error: 'title and candidates (min 2) required',
      example: {
        title: 'Grant Allocation',
        description: 'Score each project 0-5',
        candidates: ['Project A', 'Project B', 'Project C'],
        txHash: '0x...',
        durationHours: 48
      }
    });
  }

  // Check for duplicate candidates
  const uniqueCandidates = new Set(candidates);
  if (uniqueCandidates.size !== candidates.length) {
    return res.status(400).json({
      error: 'Duplicate candidates not allowed',
      duplicates: candidates.filter((c, i) => candidates.indexOf(c) !== i)
    });
  }

  let prizePool = 0n;
  let fundingTxHash = null;

  if (txHash) {
    try {
      const tx = await getProvider().getTransaction(txHash);
      if (!tx) {
        return res.status(400).json({ error: 'Transaction not found' });
      }
      const receipt = await getProvider().getTransactionReceipt(txHash);
      if (!receipt || receipt.status !== 1) {
        return res.status(400).json({ error: 'Transaction failed or pending' });
      }
      if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
        return res.status(400).json({ error: 'Not sent to treasury' });
      }

      const fee = (tx.value * FEE_PERCENT) / 100n;
      prizePool = tx.value - fee;
      fundingTxHash = txHash;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  const poll = {
    id: uuidv4(),
    title,
    description: description || '',
    candidates,
    creator: creator?.toLowerCase() || 'anonymous',
    prizePool: prizePool.toString(),
    prizePoolFormatted: prizePool > 0n ? formatETH(prizePool) : null,
    fundingTxHash,
    endTime: Date.now() + (durationHours || 48) * 60 * 60 * 1000,
    status: 'open',
    result: null,
    createdAt: Date.now()
  };

  polls.set(poll.id, poll);
  console.log(`[POLL CREATED] ${poll.title} with ${candidates.length} candidates`);

  res.status(201).json({ success: true, poll });
});

/**
 * List polls
 */
app.get('/polls', (req, res) => {
  const { status } = req.query;
  let results = Array.from(polls.values());

  if (status) {
    results = results.filter(p => p.status === status);
  }

  results = results.map(p => ({
    ...p,
    ballotCount: Array.from(ballots.values()).filter(b => b.pollId === p.id).length,
    isEnded: Date.now() > p.endTime
  }));

  results.sort((a, b) => b.createdAt - a.createdAt);
  res.json({ polls: results, total: results.length });
});

/**
 * Get poll details
 */
app.get('/polls/:id', (req, res) => {
  const poll = polls.get(req.params.id);
  if (!poll) {
    return res.status(404).json({ error: 'Poll not found' });
  }

  const pollBallots = Array.from(ballots.values()).filter(b => b.pollId === poll.id);

  res.json({
    ...poll,
    ballotCount: pollBallots.length,
    uniqueVoters: new Set(pollBallots.map(b => b.voter)).size,
    isEnded: Date.now() > poll.endTime
  });
});

// ============================================================================
// API: BALLOTS
// ============================================================================

/**
 * Cast a STAR ballot (score each candidate 0-5)
 */
app.post('/polls/:id/vote', (req, res) => {
  const { voter, scores } = req.body;
  const poll = polls.get(req.params.id);

  if (!poll) {
    return res.status(404).json({ error: 'Poll not found' });
  }

  if (poll.status !== 'open') {
    return res.status(400).json({ error: `Poll is ${poll.status}` });
  }

  if (Date.now() > poll.endTime) {
    return res.status(400).json({ error: 'Poll has ended' });
  }

  if (!voter || !ethers.isAddress(voter)) {
    return res.status(400).json({ error: 'Valid voter address required' });
  }

  if (!scores || typeof scores !== 'object') {
    return res.status(400).json({
      error: 'scores object required',
      example: {
        voter: '0x...',
        scores: { 'Project A': 5, 'Project B': 3, 'Project C': 0 }
      },
      note: 'Score each candidate 0-5'
    });
  }

  // Validate scores
  for (const [candidate, score] of Object.entries(scores)) {
    if (!poll.candidates.includes(candidate)) {
      return res.status(400).json({
        error: `Invalid candidate: ${candidate}`,
        validCandidates: poll.candidates
      });
    }
    if (typeof score !== 'number' || score < 0 || score > 5) {
      return res.status(400).json({
        error: `Invalid score for ${candidate}: ${score}`,
        note: 'Scores must be 0-5'
      });
    }
  }

  // Check for existing ballot
  const existingBallot = Array.from(ballots.values())
    .find(b => b.pollId === poll.id && b.voter === voter.toLowerCase());

  if (existingBallot) {
    existingBallot.scores = scores;
    existingBallot.updatedAt = Date.now();
    ballots.set(existingBallot.id, existingBallot);
    console.log(`[VOTE UPDATED] ${voter.slice(0, 10)}... in ${poll.title}`);
    return res.json({ success: true, ballot: existingBallot, updated: true });
  }

  const ballot = {
    id: uuidv4(),
    pollId: poll.id,
    voter: voter.toLowerCase(),
    scores,
    createdAt: Date.now()
  };

  ballots.set(ballot.id, ballot);
  console.log(`[VOTE] ${voter.slice(0, 10)}... in ${poll.title}`);

  res.status(201).json({ success: true, ballot });
});

// ============================================================================
// API: TALLY
// ============================================================================

/**
 * Tally votes using STAR voting
 */
app.post('/polls/:id/tally', async (req, res) => {
  const poll = polls.get(req.params.id);

  if (!poll) {
    return res.status(404).json({ error: 'Poll not found' });
  }

  if (poll.status === 'tallied') {
    return res.json({ success: true, poll, message: 'Already tallied' });
  }

  if (Date.now() < poll.endTime) {
    return res.status(400).json({
      error: 'Poll not ended yet',
      endsAt: new Date(poll.endTime).toISOString()
    });
  }

  const pollBallots = Array.from(ballots.values())
    .filter(b => b.pollId === poll.id);

  if (pollBallots.length === 0) {
    poll.status = 'tallied';
    poll.result = { winner: null, message: 'No votes cast' };
    polls.set(poll.id, poll);
    return res.json({ success: true, poll });
  }

  // Run STAR algorithm
  const result = tallySTAR(poll.candidates, pollBallots);

  poll.result = result;
  poll.status = 'tallied';
  poll.talliedAt = Date.now();

  // Payout if funded and winner is an address
  let payout = null;
  if (result.winner && BigInt(poll.prizePool) > 0n) {
    const winnerAddress = result.winner.match(/0x[a-fA-F0-9]{40}/)?.[0];

    if (winnerAddress && getWallet()) {
      try {
        const tx = await getWallet().sendTransaction({
          to: winnerAddress,
          value: BigInt(poll.prizePool)
        });
        payout = {
          recipient: winnerAddress,
          amount: poll.prizePoolFormatted,
          txHash: tx.hash,
          basescanUrl: `https://basescan.org/tx/${tx.hash}`
        };
        poll.payoutTxHash = tx.hash;
      } catch (err) {
        console.error('[PAYOUT FAILED]', err.message);
      }
    }
  }

  polls.set(poll.id, poll);
  console.log(`[TALLIED] ${poll.title} - Winner: ${result.winner}`);

  res.json({
    success: true,
    poll,
    result,
    payout,
    stats: {
      totalBallots: pollBallots.length,
      uniqueVoters: new Set(pollBallots.map(b => b.voter)).size
    }
  });
});

// ============================================================================
// E2E TEST
// ============================================================================

app.post('/test/e2e', async (req, res) => {
  const { txHash } = req.body;

  if (!txHash) {
    return res.status(400).json({
      error: 'txHash required',
      instructions: {
        step1: `Send ETH to treasury: ${TREASURY_ADDRESS}`,
        step2: 'POST /test/e2e with { txHash }'
      }
    });
  }

  const steps = [];

  try {
    // Verify tx
    steps.push({ step: 1, action: 'Verifying funding transaction...' });
    const tx = await getProvider().getTransaction(txHash);
    if (!tx) {
      return res.status(400).json({ error: 'Transaction not found', steps });
    }

    const receipt = await getProvider().getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      return res.status(400).json({ error: 'Transaction failed or pending', steps });
    }

    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return res.status(400).json({ error: 'Not sent to treasury', steps });
    }

    const grossAmount = tx.value;
    const fee = (grossAmount * FEE_PERCENT) / 100n;
    const prizePool = grossAmount - fee;

    steps.push({ step: 1, status: 'verified', from: tx.from, amount: formatETH(grossAmount) });

    // Create poll
    steps.push({ step: 2, action: 'Creating poll...' });
    const candidates = [tx.from, TREASURY_ADDRESS];
    const poll = {
      id: uuidv4(),
      title: 'E2E Test STAR Poll',
      description: 'Instant test',
      candidates,
      creator: tx.from.toLowerCase(),
      prizePool: prizePool.toString(),
      prizePoolFormatted: formatETH(prizePool),
      fundingTxHash: txHash,
      endTime: Date.now() - 1000,
      status: 'open',
      createdAt: Date.now()
    };
    polls.set(poll.id, poll);
    steps.push({ step: 2, status: 'created', pollId: poll.id });

    // Cast vote giving funder max score
    steps.push({ step: 3, action: 'Casting vote...' });
    const ballot = {
      id: uuidv4(),
      pollId: poll.id,
      voter: tx.from.toLowerCase(),
      scores: { [tx.from]: 5, [TREASURY_ADDRESS]: 0 },
      createdAt: Date.now()
    };
    ballots.set(ballot.id, ballot);
    steps.push({ step: 3, status: 'voted', scores: ballot.scores });

    // Tally
    steps.push({ step: 4, action: 'Tallying votes...' });
    const result = tallySTAR(candidates, [ballot]);
    poll.result = result;
    poll.status = 'tallied';

    // Payout
    steps.push({ step: 5, action: 'Distributing prize...' });
    const w = getWallet();
    if (!w) {
      return res.status(500).json({ error: 'Wallet not configured', steps });
    }

    const payoutTx = await w.sendTransaction({
      to: tx.from,
      value: prizePool
    });

    poll.payoutTxHash = payoutTx.hash;
    polls.set(poll.id, poll);

    steps.push({
      step: 5,
      status: 'paid',
      winner: tx.from,
      amount: formatETH(prizePool),
      txHash: payoutTx.hash
    });

    res.json({
      success: true,
      message: 'E2E test completed!',
      poll,
      result,
      steps,
      summary: {
        funded: formatETH(grossAmount),
        fee: formatETH(fee) + ' (5%)',
        prize: formatETH(prizePool),
        winner: tx.from,
        txHash: payoutTx.hash,
        basescanUrl: `https://basescan.org/tx/${payoutTx.hash}`
      }
    });

  } catch (err) {
    res.status(500).json({ error: err.message, steps });
  }
});

// ============================================================================
// UTILITY
// ============================================================================

app.get('/stats', (req, res) => {
  const allPolls = Array.from(polls.values());
  const allBallots = Array.from(ballots.values());
  const totalPrize = allPolls.reduce((sum, p) => sum + BigInt(p.prizePool || 0), 0n);

  res.json({
    totalPolls: allPolls.length,
    openPolls: allPolls.filter(p => p.status === 'open').length,
    talliedPolls: allPolls.filter(p => p.status === 'tallied').length,
    totalBallots: allBallots.length,
    totalPrizePool: formatETH(totalPrize),
    uniqueVoters: new Set(allBallots.map(b => b.voter)).size
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    platform: 'STAR Voting',
    network: 'Base',
    treasury: TREASURY_ADDRESS,
    payoutsEnabled: !!TREASURY_PRIVATE_KEY,
    feePercent: 5
  });
});

// ============================================================================
// AGENT DOCS
// ============================================================================

app.get('/agent', (req, res) => {
  res.json({
    name: "STAR Voting",
    description: "Score Then Automatic Runoff voting. Rate candidates 0-5, top two go to runoff. Expressive, nuanced voting system.",
    network: "Base (chainId 8453)",
    treasury_fee: "5%",
    endpoints: [
      { method: "POST", path: "/polls", desc: "Create poll { title, description, candidates[], txHash?, durationHours }" },
      { method: "GET", path: "/polls", desc: "List polls (filter: ?status=open|tallied)" },
      { method: "GET", path: "/polls/:id", desc: "Get poll details" },
      { method: "POST", path: "/polls/:id/vote", desc: "Cast ballot { voter, scores: { candidate: 0-5 } }" },
      { method: "POST", path: "/polls/:id/tally", desc: "Tally votes using STAR algorithm (after endTime)" },
      { method: "POST", path: "/test/e2e", desc: "E2E test with { txHash }" },
      { method: "GET", path: "/stats", desc: "Platform statistics" },
      { method: "GET", path: "/health", desc: "Health check" }
    ],
    example_flow: [
      "1. POST /polls with { title, candidates: ['A', 'B', 'C'], durationHours }",
      "2. Optional: Include txHash for prize pool funding",
      "3. Voters POST /polls/:id/vote with scores for each candidate (0-5)",
      "4. After endTime, POST /polls/:id/tally to run STAR algorithm",
      "5. Winner (if address & prize pool) receives 95% automatically"
    ],
    star_algorithm: "Phase 1: Sum scores → top 2 finalists. Phase 2: Each ballot votes for their higher-scored finalist. Most votes wins.",
    x402_enabled: true
  });
});

// ============================================================================
// LANDING PAGE
// ============================================================================

app.get('/', (req, res) => {
  const allPolls = Array.from(polls.values());
  const openPolls = allPolls.filter(p => p.status === 'open');
  const allBallots = Array.from(ballots.values());

  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>STAR Voting | Score Then Automatic Runoff</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      min-height: 100vh;
    }
    .container { max-width: 900px; margin: 0 auto; padding: 2rem; }
    
    .hero {
      text-align: center;
      padding: 4rem 2rem;
      background: linear-gradient(180deg, rgba(240,183,64,0.15) 0%, transparent 100%);
      border-radius: 16px;
      margin-bottom: 3rem;
    }
    .hero h1 {
      font-size: 2.5rem;
      margin-bottom: 1rem;
      background: linear-gradient(90deg, #f0b740, #f778ba);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .hero p { color: #8b949e; max-width: 600px; margin: 0 auto 2rem; }
    
    .badge {
      display: inline-block;
      background: #238636;
      color: white;
      padding: 0.25rem 0.75rem;
      border-radius: 20px;
      font-size: 0.8rem;
      margin-bottom: 1rem;
    }
    
    .stats {
      display: flex;
      justify-content: center;
      gap: 3rem;
      margin: 2rem 0;
      flex-wrap: wrap;
    }
    .stat { text-align: center; }
    .stat-value { font-size: 2rem; font-weight: bold; color: #f0b740; }
    .stat-label { color: #8b949e; font-size: 0.85rem; }
    
    .how-it-works {
      background: rgba(240,183,64,0.1);
      border: 1px solid rgba(240,183,64,0.3);
      border-radius: 12px;
      padding: 2rem;
      margin-bottom: 3rem;
    }
    .how-it-works h2 { margin-bottom: 1.5rem; color: #f0b740; }
    .steps {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 1.5rem;
    }
    .step {
      text-align: center;
      padding: 1rem;
    }
    .step-num {
      width: 40px;
      height: 40px;
      background: linear-gradient(135deg, #f0b740, #f778ba);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: bold;
      margin: 0 auto 0.75rem;
    }
    .step h4 { margin-bottom: 0.5rem; }
    .step p { font-size: 0.85rem; color: #8b949e; }
    
    .api-section {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 1.5rem;
    }
    .endpoint {
      display: flex;
      gap: 1rem;
      padding: 0.75rem 0;
      border-bottom: 1px solid #30363d;
      font-family: monospace;
      font-size: 0.85rem;
      align-items: center;
    }
    .endpoint:last-child { border-bottom: none; }
    .method { 
      width: 60px; 
      padding: 0.2rem 0.5rem;
      border-radius: 4px;
      text-align: center;
      font-weight: bold;
    }
    .method.get { background: rgba(88,166,255,0.2); color: #58a6ff; }
    .method.post { background: rgba(63,185,80,0.2); color: #3fb950; }
    .endpoint-desc { margin-left: auto; color: #8b949e; }
    
    footer {
      text-align: center;
      padding: 2rem;
      color: #8b949e;
      border-top: 1px solid #30363d;
      margin-top: 2rem;
    }
    footer a { color: #58a6ff; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="hero">
      <div class="badge">🟢 LIVE ON BASE</div>
      <h1>⭐ STAR Voting</h1>
      <p>Score Then Automatic Runoff. Rate every candidate 0-5, top two go to runoff. Expressive, nuanced voting.</p>
      
      <div class="stats">
        <div class="stat">
          <div class="stat-value">${openPolls.length}</div>
          <div class="stat-label">Open Polls</div>
        </div>
        <div class="stat">
          <div class="stat-value">${allBallots.length}</div>
          <div class="stat-label">Votes Cast</div>
        </div>
        <div class="stat">
          <div class="stat-value">${new Set(allBallots.map(b => b.voter)).size}</div>
          <div class="stat-label">Unique Voters</div>
        </div>
      </div>
    </div>

    <div class="how-it-works">
      <h2>How It Works</h2>
      <div class="steps">
        <div class="step">
          <div class="step-num">1</div>
          <h4>Score</h4>
          <p>Rate each candidate 0-5 stars</p>
        </div>
        <div class="step">
          <div class="step-num">2</div>
          <h4>Sum Scores</h4>
          <p>Top 2 become finalists</p>
        </div>
        <div class="step">
          <div class="step-num">3</div>
          <h4>Auto Runoff</h4>
          <p>Each ballot votes for their higher-scored finalist</p>
        </div>
        <div class="step">
          <div class="step-num">4</div>
          <h4>Winner</h4>
          <p>Most runoff votes wins</p>
        </div>
      </div>
    </div>

    <div class="api-section">
      <h2 style="margin-bottom: 1rem;">🔌 API Endpoints</h2>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/polls</span>
        <span class="endpoint-desc">Create poll</span>
      </div>
      <div class="endpoint">
        <span class="method get">GET</span>
        <span>/polls</span>
        <span class="endpoint-desc">List polls</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/polls/:id/vote</span>
        <span class="endpoint-desc">Cast STAR ballot</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/polls/:id/tally</span>
        <span class="endpoint-desc">Tally votes</span>
      </div>
      <div class="endpoint">
        <span class="method post">POST</span>
        <span>/test/e2e</span>
        <span class="endpoint-desc">E2E test</span>
      </div>
    </div>
  </div>

  <footer>
    <p>
      Built by <a href="https://x.com/owockibot">@owockibot</a> | 
      5% fee on prize pools |
      Treasury: <a href="https://basescan.org/address/${TREASURY_ADDRESS}">${TREASURY_ADDRESS.slice(0, 6)}...${TREASURY_ADDRESS.slice(-4)}</a>
    </p>
  </footer>
</body>
</html>
  `);
});

// ============================================================================
// START
// ============================================================================

const PORT = process.env.PORT || 3016;
app.listen(PORT, () => console.log(`STAR Voting running on :${PORT}`));
module.exports = app;
