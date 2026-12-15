<script setup lang="ts">
// A device's upload to a server whose attachments live in S3: the server never holds the file. It reads the
// device's stream and writes the bucket's multipart upload in one loop: each piece counted and hashed as it passes,
// copied into the buffer of a part, a full part sent in the background, `concurrency` of them on their way at most.
// When every slot is taken the server stops reading, and the transport holds the device back. The upload is
// completed only if the count and the hash are the digest's; until then the bucket shows nothing of it.
// Depicts: src/sync/manager.js (#upload: the probe, then #streamUp: the store's chunks pumped into the link's
// stream), src/sync/chunks.js (pump, drain), src/sync/hosting.js (blobPut: the door, the cap by the probe's size,
// keep, answerOf), src/blobs/pipe.js (keep: counted, hashed, written into a session, committed or aborted),
// src/s3/session.js (the part's buffer, `concurrency` parts on their way, the multipart upload at the blob's own
// key, the commit), src/s3/s3.js (partSize 8 MiB and concurrency 4 by default).
import SyncFigure from './SyncFigure.vue';

const steps = [
  'The server took the phone’s push, so the phone asks whether it holds the bytes: a blobPut probe with the digest and the size. It does not, the size is within its limit, and the connection carries streams.',
  'The phone reads the file from its own engine a chunk at a time and writes each chunk into a wrpc stream, which sends it in 64 KiB pieces, a piece when the socket took the one before.',
  'The server reads a piece only when it stored the one before: it counts it, feeds it to SHA-256 and copies it into the buffer of one part. Nothing goes to its disk and nothing holds the file.',
  'At 8 MiB the part is full. The server begins a multipart upload at the blob’s own key, sends the part in the background (UploadPart) and goes on reading into a fresh buffer.',
  'The bucket is slower than the phone: four parts are on their way and the next buffer is full. The server stops reading, and wrpc holds the phone back. One upload holds (4 + 1) × 8 MiB = 40 MiB on the server, whatever the size of the file.',
  'A part lands, a slot frees, and the stream moves again. The parts already in the bucket are no object yet: nobody can read half a file.',
  'After the last piece the count and the hash are the digest’s: the server sends the last part and completes the upload, and the object appears whole. Other bytes would abort the upload and leave nothing.',
];

const MIB = 8;
// Per step: how full the part's buffer is, how many parts are on their way, how many landed in the bucket.
const FILL = [0, 0.3, 0.75, 0.2, 1, 0.5, 0];
const FLYING = [0, 0, 0, 1, 4, 3, 0];
const LANDED = [0, 0, 0, 0, 2, 5, 0];
const SLOTS = [0, 1, 2, 3];
const PARTS = [0, 1, 2, 3, 4, 5, 6, 7];
// The pieces on the link: flowing (two positions, so a step moves them), held at the server's door, or gone.
const flowing = (step: number) => step >= 1 && step <= 5 && step !== 4;
const pieceAt = (i: number, step: number) => (step === 4 ? 190 + i * 16 : 122 + i * 40 + (step % 2) * 16);
const reading = (step: number) => flowing(step);
const held = (step: number) => step === 4;
const done = (step: number) => step === 6;

const BAR = { x: 250, y: 138, w: 204, h: 22 };
</script>

<template>
  <SyncFigure
    caption="An upload through the server into S3: read, hashed and sent on a part at a time, never held whole"
    :steps="steps"
    :key-step="4"
  >
    <template #default="{ step, grad }">
      <!-- the phone -->
      <circle class="f-node" cx="62" cy="96" r="28" :fill="grad" />
      <text class="f-node-text" x="62" y="96">phone</text>
      <rect class="f-card" x="10" y="142" width="104" height="52" rx="10" />
      <text class="f-muted" x="22" y="162">its engine</text>
      <text class="f-text f-mono" x="22" y="182">film.mp4</text>
      <text :class="['f-text', 'f-changed', { 'f-hidden': !held(step) }]" x="62" y="222" text-anchor="middle">held back</text>
      <text :class="['f-muted', { 'f-hidden': !held(step) }]" x="62" y="240" text-anchor="middle">by wrpc</text>

      <!-- the connection: a wrpc stream of 64 KiB pieces -->
      <line class="f-link" x1="92" y1="96" x2="236" y2="96" />
      <text class="f-muted" x="164" y="126" text-anchor="middle">wrpc stream</text>
      <text class="f-muted" x="164" y="142" text-anchor="middle">64 KiB pieces</text>
      <g :class="{ 'f-hidden': step !== 0 }" :style="{ transform: 'translate(164px, 72px)' }">
        <rect class="f-peer-c" x="-40" y="-10" width="80" height="20" rx="10" />
        <text class="f-packet-text" x="0" y="0">probe</text>
      </g>
      <g
        v-for="i in [0, 1, 2]"
        :key="i"
        :class="{ 'f-hidden': !flowing(step) && !held(step) }"
        :style="{ transform: `translate(${pieceAt(i, step)}px, 96px)` }"
      >
        <rect class="f-peer-a" x="-7" y="-7" width="14" height="14" rx="3" />
      </g>

      <!-- the server -->
      <rect class="f-card" x="236" y="20" width="232" height="262" rx="12" />
      <text class="f-muted" x="250" y="40">server: database + unit()</text>
      <rect :class="reading(step) ? 'f-peer-b' : 'f-cell'" x="250" y="54" width="204" height="44" rx="8" />
      <text :class="reading(step) ? 'f-packet-text' : 'f-text f-mono'" x="352" :y="reading(step) ? 68 : 72" text-anchor="middle">keep</text>
      <text :class="reading(step) ? 'f-packet-text' : 'f-muted'" x="352" :y="reading(step) ? 86 : 90" text-anchor="middle">
        {{ held(step) ? 'waits for a slot' : done(step) ? 'count ✓ SHA-256 ✓' : 'counts · SHA-256' }}
      </text>

      <text class="f-muted" x="250" y="130">the part being filled</text>
      <text class="f-text f-mono" x="454" y="130" text-anchor="end">{{ (FILL[step] * MIB).toFixed(1) }} / 8 MiB</text>
      <rect class="f-cell" :x="BAR.x" :y="BAR.y" :width="BAR.w" :height="BAR.h" rx="5" />
      <rect
        class="f-peer-a"
        x="0"
        y="0"
        :width="BAR.w"
        :height="BAR.h"
        rx="5"
        :style="{ transform: `translate(${BAR.x}px, ${BAR.y}px) scaleX(${Math.max(FILL[step], 0.001)})` }"
      />

      <text class="f-muted" x="250" y="188">parts on their way · 4 at most</text>
      <g v-for="i in SLOTS" :key="i">
        <rect :class="i < FLYING[step] ? 'f-peer-a' : 'f-cell'" :x="250 + i * 52" y="196" width="48" height="24" rx="5" />
        <text :class="['f-packet-text', { 'f-hidden': i >= FLYING[step] }]" :x="274 + i * 52" y="208">8 MiB</text>
      </g>

      <text :class="['f-text', { 'f-changed': held(step) }]" x="352" y="252" text-anchor="middle">at most (4 + 1) × 8 MiB = 40 MiB</text>
      <text class="f-muted" x="352" y="270" text-anchor="middle">whatever the size of the file</text>

      <!-- server → bucket -->
      <line class="f-link" x1="468" y1="208" x2="526" y2="208" />
      <g :class="{ 'f-hidden': step !== 3 && step !== 5 }" :style="{ transform: `translate(${step >= 5 ? 512 : 482}px, 178px)` }">
        <rect class="f-peer-a" x="-42" y="-10" width="84" height="20" rx="10" />
        <text class="f-packet-text" x="0" y="0">UploadPart</text>
      </g>
      <g :class="{ 'f-hidden': !done(step) }" :style="{ transform: 'translate(497px, 178px)' }">
        <rect class="f-peer-c" x="-40" y="-10" width="80" height="20" rx="10" />
        <text class="f-packet-text" x="0" y="0">Complete</text>
      </g>

      <!-- the bucket -->
      <rect class="f-card" x="526" y="20" width="184" height="262" rx="12" />
      <text class="f-muted" x="540" y="40">S3 bucket</text>
      <text class="f-text f-mono" x="540" y="66">blobs/&lt;path&gt;/4c4b…</text>
      <g :class="{ 'f-hidden': done(step) }">
        <text class="f-muted" x="540" y="92">multipart upload</text>
        <g v-for="i in PARTS" :key="i">
          <rect :class="i < LANDED[step] ? 'f-peer-a' : 'f-cell'" :x="540 + i * 20" y="102" width="16" height="16" rx="3" />
        </g>
        <text class="f-muted" x="540" y="140">read by nobody until</text>
        <text class="f-muted" x="540" y="156">it is completed</text>
      </g>
      <g :class="{ 'f-hidden': !done(step) }">
        <rect class="f-peer-b" x="540" y="84" width="156" height="40" rx="8" />
        <text class="f-packet-text" x="618" y="104">the object, whole</text>
        <rect class="f-ok" x="552" y="140" width="132" height="24" rx="12" />
        <text class="f-packet-text" x="618" y="152">readable now</text>
      </g>
    </template>
  </SyncFigure>
</template>
