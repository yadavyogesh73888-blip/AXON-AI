require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ==================== 1. CHAT & CODING ROUTER ====================
// Coding -> OpenRouter | Normal Chat -> Groq (Without Llama-4-Scout)
app.post('/api/chat', async (req, res) => {
  try {
    const { message, systemPrompt, history = [], isCodeRequest = false } = req.body;
    const lower = String(message || '').toLowerCase();
    const needsCode = isCodeRequest || /\b(code|html|css|javascript|python|react|node|sql|function|script|bug|error|api|program|app banao)\b/i.test(lower);

    const messages = [
      { role: 'system', content: systemPrompt || 'You are AXON AI built by DEVLOPER MRS.' },
      ...history.slice(-14),
      { role: 'user', content: message }
    ];

    // CODE WRITING -> OPENROUTER API
    if (needsCode && process.env.OPENROUTER_API_KEY) {
      const orRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://axon-ai.onrender.com',
          'X-Title': 'AXON AI'
        },
        body: JSON.stringify({
          model: process.env.OPENROUTER_MODEL || 'qwen/qwen-2.5-coder-32b-instruct',
          messages,
          temperature: 0.45,
          max_tokens: 8000
        })
      });
      const orData = await orRes.json();
      if (orRes.ok && orData.choices?.[0]?.message?.content) {
        return res.json({ reply: orData.choices[0].message.content, engine: 'coding' });
      }
    }

    // NORMAL CHAT -> GROQ API (Strict Ban on llama-4-scout)
    let groqModel = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
    if (/scout/i.test(groqModel)) groqModel = 'llama-3.3-70b-versatile';

    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: groqModel,
        messages,
        temperature: 0.85,
        presence_penalty: 0.4,
        frequency_penalty: 0.3,
        max_tokens: 4096
      })
    });
    const groqData = await groqRes.json();
    if (!groqRes.ok) throw new Error(groqData.error?.message || 'Chat API failed');
    res.json({ reply: groqData.choices[0].message.content, engine: 'chat' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 2. VISION (NO LLAMA-4-SCOUT) ====================
app.post('/api/vision', async (req, res) => {
  try {
    const { image, question } = req.body;
    // Using Groq Llama-3.2 Vision or OpenRouter Vision (Never llama-4-scout)
    const visionModel = 'llama-3.2-90b-vision-preview';
    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: visionModel,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: question || 'Describe this image clearly.' },
              { type: 'image_url', image_url: { url: image } }
            ]
          }
        ],
        max_tokens: 1024
      })
    });
    const data = await groqRes.json();
    if (!groqRes.ok) throw new Error(data.error?.message || 'Vision error');
    res.json({ reply: data.choices[0].message.content });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 3. REAL IMAGE GENERATION (CLOUDFLARE + STABILITY) ====================
app.post('/api/generate-image', async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: 'Prompt required' });

    // Primary: Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)
    if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN) {
      const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
      const cfRes = await fetch(cfUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ prompt, steps: 6 })
      });
      if (cfRes.ok) {
        const cfJson = await cfRes.json();
        if (cfJson.result?.image) {
          return res.json({ imageUrl: `data:image/png;base64,${cfJson.result.image}` });
        }
      }
    }

    // Secondary: Stability AI
    if (process.env.STABILITY_API_KEY) {
      const stabRes = await fetch('https://api.stability.ai/v1/generation/stable-diffusion-xl-1024-v1-0/text-to-image', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.STABILITY_API_KEY}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({
          text_prompts: [{ text: prompt, weight: 1 }],
          cfg_scale: 7,
          height: 1024,
          width: 1024,
          samples: 1,
          steps: 30
        })
      });
      const stabData = await stabRes.json();
      if (stabRes.ok && stabData.artifacts?.[0]?.base64) {
        return res.json({ imageUrl: `data:image/png;base64,${stabData.artifacts[0].base64}` });
      }
    }

    throw new Error('Configure CLOUDFLARE_API_TOKEN or STABILITY_API_KEY in Render.');
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 4. REAL IMAGE EDITING (REPLICATE + STABILITY) ====================
app.post('/api/edit-image', async (req, res) => {
  try {
    const { image, prompt, heavyTool } = req.body;
    const enhancedPrompt = heavyTool && heavyTool !== 'standard'
      ? `${prompt}, ultra realistic VFX CGI studio quality, ${heavyTool}`
      : prompt;

    if (process.env.REPLICATE_API_TOKEN) {
      const repRes = await fetch('https://api.replicate.com/v1/predictions', {
        method: 'POST',
        headers: {
          'Authorization': `Token ${process.env.REPLICATE_API_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          version: '30c1d0b916a6f8efce20493f5d61ee27491ab2a60437c13c588468b9810ec23f', // instruct-pix2pix
          input: { image, prompt: enhancedPrompt }
        })
      });
      let pred = await repRes.json();
      while (pred.status === 'starting' || pred.status === 'processing') {
        await new Promise(r => setTimeout(r, 1500));
        const poll = await fetch(`https://api.replicate.com/v1/predictions/${pred.id}`, {
          headers: { 'Authorization': `Token ${process.env.REPLICATE_API_TOKEN}` }
        });
        pred = await poll.json();
      }
      const outUrl = Array.isArray(pred.output) ? pred.output[0] : pred.output;
      if (outUrl) return res.json({ imageUrl: outUrl });
    }

    throw new Error('Real image editing requires REPLICATE_API_TOKEN.');
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 5. REAL VIDEO GENERATION & VFX/CGI EDITING (REPLICATE) ====================
app.post('/api/generate-video', async (req, res) => {
  try {
    const { prompt, image } = req.body;
    if (!process.env.REPLICATE_API_TOKEN) throw new Error('REPLICATE_API_TOKEN missing');

    const repRes = await fetch('https://api.replicate.com/v1/predictions', {
      method: 'POST',
      headers: {
        'Authorization': `Token ${process.env.REPLICATE_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        version: '9f747673945c62801b13b84701c783929c0ee784e4748ec062204894dda1a351', // Zeroscope v2 XL
        input: { prompt, num_frames: 24, fps: 8, width: 576, height: 320 }
      })
    });
    const pred = await repRes.json();
    if (!repRes.ok) throw new Error(pred.detail || 'Video API failed');
    res.json({ jobId: pred.id, status: pred.status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/edit-video', async (req, res) => {
  try {
    const { video, prompt, vfxTool } = req.body;
    if (!process.env.REPLICATE_API_TOKEN) throw new Error('REPLICATE_API_TOKEN missing');

    const vfxPrompt = `${prompt} — Hollywood VFX CGI Compositing, Ray-Tracing, 4K Cinema Grade (${vfxTool || 'VFX'})`;
    const repRes = await fetch('https://api.replicate.com/v1/predictions', {
      method: 'POST',
      headers: {
        'Authorization': `Token ${process.env.REPLICATE_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        version: '9f747673945c62801b13b84701c783929c0ee784e4748ec062204894dda1a351',
        input: { prompt: vfxPrompt, init_video: video }
      })
    });
    const pred = await repRes.json();
    res.json({ jobId: pred.id, status: pred.status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/video-status/:id', async (req, res) => {
  try {
    const poll = await fetch(`https://api.replicate.com/v1/predictions/${req.params.id}`, {
      headers: { 'Authorization': `Token ${process.env.REPLICATE_API_TOKEN}` }
    });
    const pred = await poll.json();
    const videoUrl = Array.isArray(pred.output) ? pred.output[0] : pred.output;
    res.json({
      status: pred.status,
      progress: pred.status === 'succeeded' ? 100 : 65,
      videoUrl: videoUrl || ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 6. FREE REAL WEB SEARCH ENGINE (DUCKDUCKGO + SEARXNG) ====================
app.post('/api/web-search', async (req, res) => {
  try {
    const { query } = req.body;
    const cleanQ = String(query || 'Latest news India').trim();
    let results = [];

    // 1. Try SEARXNG_URL if working
    if (process.env.SEARXNG_URL) {
      try {
        const sxRes = await fetch(`${process.env.SEARXNG_URL.replace(/\/$/, '')}/search?q=${encodeURIComponent(cleanQ)}&format=json`);
        if (sxRes.ok) {
          const sxData = await sxRes.json();
          results = (sxData.results || []).slice(0, 6).map(r => ({
            title: r.title,
            snippet: r.content,
            url: r.url
          }));
        }
      } catch (e) {}
    }

    // 2. Free Fallback: DuckDuckGo HTML Search (Zero API Key Required)
    if (!results.length) {
      const ddgRes = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQ)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      const html = await ddgRes.text();
      const blocks = html.split('class="result__body"').slice(1, 7);
      for (const b of blocks) {
        const titleMatch = b.match(/class="result__a"[^>]*>([\s\S]*?)<\/a>/i);
        const linkMatch = b.match(/href="([^"]+)"/i);
        const snipMatch = b.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i);
        if (titleMatch) {
          let href = linkMatch ? linkMatch[1] : '';
          if (href.includes('uddg=')) {
            const u = new URLSearchParams(href.split('?')[1]).get('uddg');
            if (u) href = decodeURIComponent(u);
          }
          results.push({
            title: titleMatch[1].replace(/<[^>]+>/g, '').trim(),
            snippet: snipMatch ? snipMatch[1].replace(/<[^>]+>/g, '').trim() : '',
            url: href
          });
        }
      }
    }

    res.json({
      summary: `Ajj ki taja News / Live Search (${cleanQ}):`,
      results
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 7. CHAT TTS (ELEVENLABS) & LIVE VIDEO CALL TTS ====================
app.post('/api/tts', async (req, res) => {
  try {
    const { text, voiceId, mode = 'chat', stability = 0.45 } = req.body;

    // LIVE VIDEO CALL VOICE -> Fast Neural Stream (Zero Brand Exposure)
    if (mode === 'videocall') {
      const callVoice = req.body.gender === 'male' ? 'Brian' : 'Aditi';
      const seUrl = `https://api.streamelements.com/kappa/v2/speech?voice=${callVoice}&text=${encodeURIComponent(text)}`;
      const seRes = await fetch(seUrl);
      if (seRes.ok) {
        const buf = Buffer.from(await seRes.arrayBuffer());
        res.set('Content-Type', 'audio/mpeg');
        return res.send(buf);
      }
    }

    // NORMAL CHAT SPEAK BUTTON -> ELEVENLABS API (.env ELEVENLABS_API_KEY)
    if (process.env.ELEVENLABS_API_KEY) {
      const targetVoice = voiceId || '21m00Tcm4TlvDq8ikWAM';
      const elRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${targetVoice}/stream`, {
        method: 'POST',
        headers: {
          'xi-api-key': process.env.ELEVENLABS_API_KEY,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg'
        },
        body: JSON.stringify({
          text,
          model_id: 'eleven_multilingual_v2',
          voice_settings: {
            stability: Number(stability) || 0.45,
            similarity_boost: 0.82,
            style: 0.35,
            use_speaker_boost: true
          }
        })
      });
      if (elRes.ok) {
        const buf = Buffer.from(await elRes.arrayBuffer());
        res.set('Content-Type', 'audio/mpeg');
        return res.send(buf);
      }
    }

    res.status(503).json({ error: 'Fallback to browser voice' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`AXON AI running on port ${PORT}`));
