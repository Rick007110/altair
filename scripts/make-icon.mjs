// Renders the Altair star app icon to src-tauri/app-icon.png (1024x1024).
// Then: npx tauri icon src-tauri/app-icon.png (or just `npm run icon`, which does both).
import sharp from 'sharp'
import { fileURLToPath } from 'node:url'

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#121a33"/>
      <stop offset="1" stop-color="#05070e"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#7cdcff" stop-opacity="0.55"/>
      <stop offset="0.45" stop-color="#4d8dff" stop-opacity="0.18"/>
      <stop offset="1" stop-color="#4d8dff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="body" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.2" stop-color="#eef9ff"/>
      <stop offset="0.44" stop-color="#a6e3ff"/>
      <stop offset="0.76" stop-color="#4d8dff"/>
      <stop offset="1" stop-color="#3442c4"/>
    </radialGradient>
    <radialGradient id="ray" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#ffffff" stop-opacity="1"/>
      <stop offset="0.6" stop-color="#dcf4ff" stop-opacity="0.6"/>
      <stop offset="1" stop-color="#dcf4ff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="shine" cx="0.36" cy="0.3" r="0.34">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="clip"><rect x="0" y="0" width="1024" height="1024" rx="230"/></clipPath>
  </defs>
  <g clip-path="url(#clip)">
    <rect width="1024" height="1024" fill="url(#tile)"/>
    <circle cx="180" cy="210" r="5" fill="#fff" opacity="0.7"/>
    <circle cx="850" cy="160" r="4" fill="#dcf4ff" opacity="0.6"/>
    <circle cx="820" cy="840" r="5" fill="#ffe0a0" opacity="0.6"/>
    <circle cx="150" cy="800" r="3.5" fill="#fff" opacity="0.5"/>
    <circle cx="512" cy="512" r="470" fill="url(#glow)"/>
    <polygon points="70,512 512,494 954,512 512,530" fill="url(#ray)"/>
    <polygon points="512,70 530,512 512,954 494,512" fill="url(#ray)"/>
    <g opacity="0.55" transform="rotate(45 512 512)">
      <polygon points="230,512 512,502 794,512 512,522" fill="url(#ray)"/>
      <polygon points="512,230 522,512 512,794 502,512" fill="url(#ray)"/>
    </g>
    <ellipse cx="512" cy="512" rx="250" ry="233" fill="url(#body)"/>
    <ellipse cx="512" cy="512" rx="250" ry="233" fill="url(#shine)"/>
  </g>
</svg>
`

const out = fileURLToPath(new URL('../src-tauri/app-icon.png', import.meta.url))
await sharp(Buffer.from(svg)).resize(1024, 1024).png().toFile(out)
console.log('wrote', out)
