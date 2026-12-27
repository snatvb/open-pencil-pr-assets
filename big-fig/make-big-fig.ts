// Writes a large synthetic .fig the way Figma stores one: noise PNG images and dummy video entries,
// uncompressed in the ZIP and named by their SHA-1, 50 images a page. Streams to disk.
//
// Copy it into scratch/ of an open-pencil checkout (after bun install and bun run build:packages):
//   bun scratch/make-big-fig.ts big.fig 3        about 3 GB
//   LAYERS=100000 bun scratch/make-big-fig.ts big.fig 2.2        100,000 more layers on ten pages
// Past 4 GB the file gets ZIP64 records. The videos are noise behind an mp4 header, they don't play.

import { createCipheriv, createHash } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'
import { crc32 } from 'node:zlib'

import { unzipSync } from 'fflate'

import { exportFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

const [out, gigabytes] = process.argv.slice(2)
if (!out || !(Number(gigabytes) > 0)) {
  console.error("usage: bun make-big-fig.ts <out.fig> <gigabytes>")
  process.exit(1)
}
const target = Number(gigabytes) * 1e9

const IMAGE_SIDE = 1200
const VIDEO_BYTES = 80 * 1024 * 1024
const VIDEO_SHARE = 0.15
const IMAGES_PER_PAGE = 50
const PIECE = 4 * 1024 * 1024
const ZEROS = Buffer.alloc(PIECE)

function noise(seed: string) {
  const key = createHash('sha256').update(seed).digest()
  const cipher = createCipheriv('aes-256-ctr', key, Buffer.alloc(16))
  return (size: number) =>
    cipher.update(size <= PIECE ? ZEROS.subarray(0, size) : Buffer.alloc(size))
}

function adler32(data: Uint8Array): number {
  let a = 1
  let b = 0
  for (let start = 0; start < data.length; start += 5552) {
    const end = Math.min(start + 5552, data.length)
    for (let i = start; i < end; i++) {
      a += data[i]
      b += a
    }
    a %= 65521
    b %= 65521
  }
  return ((b << 16) | a) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const result = Buffer.alloc(body.length + 8)
  result.writeUInt32BE(data.length, 0)
  body.copy(result, 4)
  result.writeUInt32BE(crc32(body), body.length + 4)
  return result
}

function noisePNG(seed: string): Buffer {
  const row = IMAGE_SIDE * 3 + 1
  const raw = noise(seed)(row * IMAGE_SIDE)
  for (let y = 0; y < IMAGE_SIDE; y++) {
    raw[y * row] = 0
  }
  const parts: Buffer[] = [Buffer.from([0x78, 0x01])]
  for (let start = 0; start < raw.length; start += 65535) {
    const block = raw.subarray(start, start + 65535)
    const head = Buffer.alloc(5)
    head[0] = start + 65535 >= raw.length ? 1 : 0
    head.writeUInt16LE(block.length, 1)
    head.writeUInt16LE(~block.length & 0xffff, 3)
    parts.push(head, block)
  }
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(adler32(raw))
  parts.push(sum)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(IMAGE_SIDE, 0)
  header.writeUInt32BE(IMAGE_SIDE, 4)
  header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', Buffer.concat(parts)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const MP4_HEAD = Buffer.from('0000002066747970697335366d00000200697335366973' + '6f32617663316d703431', 'hex')

function* videoPieces(seed: string): Generator<Buffer> {
  yield MP4_HEAD
  const next = noise(seed)
  for (let left = VIDEO_BYTES - MP4_HEAD.length; left > 0; left -= PIECE) {
    yield next(Math.min(PIECE, left))
  }
}

type Media = { folder: 'images' | 'videos'; pieces: () => Iterable<Buffer>; name: string }

function media(folder: Media['folder'], pieces: Media['pieces']): Media {
  const hash = createHash('sha1')
  for (const piece of pieces()) {
    hash.update(piece)
  }
  return { folder, pieces, name: hash.digest('hex') }
}

const videoCount = Math.round((target * VIDEO_SHARE) / VIDEO_BYTES)
const imageBytes = noisePNG('probe').length
const imageCount = Math.round((target - videoCount * VIDEO_BYTES) / imageBytes)
const tag = `${gigabytes}`
const images = Array.from({ length: imageCount }, (_, i) =>
  media('images', () => [noisePNG(`${tag}:image:${i}`)])
)
const videos = Array.from({ length: videoCount }, (_, i) =>
  media('videos', () => videoPieces(`${tag}:video:${i}`))
)

async function canvasEntries() {
  await initCodec()
  const graph = new SceneGraph()
  const paint = { color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 1, visible: true } as const
  const pages = [graph.getPages()[0]]
  images.forEach((image, index) => {
    const pageIndex = Math.floor(index / IMAGES_PER_PAGE)
    pages[pageIndex] ??= graph.addPage(`Page ${pageIndex + 1}`)
    const slot = index % IMAGES_PER_PAGE
    graph.createNode('RECTANGLE', pages[pageIndex].id, {
      name: `Image ${index}`,
      x: (slot % 10) * 320,
      y: Math.floor(slot / 10) * 320,
      width: 300,
      height: 300,
      fills: [{ ...paint, type: 'IMAGE', imageHash: image.name, imageScaleMode: 'FILL' }]
    })
  })
  videos.forEach((video, index) => {
    graph.createNode('RECTANGLE', pages[0].id, {
      name: `Video ${index}`,
      x: index * 320,
      y: 1700,
      width: 300,
      height: 300,
      fills: [
        {
          ...paint,
          type: 'VIDEO',
          imageHash: images[index].name,
          videoHash: video.name,
          imageScaleMode: 'FILL'
        }
      ]
    })
  })
  const layers = Number(process.env.LAYERS ?? 0)
  for (let i = 0; i < layers; i++) {
    const page = (pages[Math.floor((i * 10) / layers)] ??= graph.addPage(`Page ${pages.length + 1}`))
    const at = i % Math.ceil(layers / 10)
    graph.createNode('RECTANGLE', page.id, {
      name: `Layer ${i}`,
      x: 3400 + (at % 100) * 12,
      y: Math.floor(at / 100) * 12,
      width: 10,
      height: 10,
      fills: [{ ...paint, type: 'SOLID', color: { r: (i % 7) / 7, g: (i % 11) / 11, b: 0.5, a: 1 } }]
    })
  }
  return unzipSync(await exportFigFile(graph))
}

type Entry = { name: string; crc: number; size: number; offset: number }

const file = openSync(out, 'w')
let position = 0
function write(bytes: Uint8Array) {
  let done = 0
  while (done < bytes.length) {
    done += writeSync(file, bytes, done, bytes.length - done)
  }
  position += bytes.length
}

const U32 = 0xffffffff
const DATA_DESCRIPTOR_FLAG = 8
const DOS_DATE_1980 = 0x21
const entries: Entry[] = []

function addEntry(name: string, pieces: Iterable<Uint8Array>) {
  const entry: Entry = { name, crc: 0, size: 0, offset: position }
  const encoded = Buffer.from(name)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(DATA_DESCRIPTOR_FLAG, 6)
  local.writeUInt16LE(DOS_DATE_1980, 12)
  local.writeUInt16LE(encoded.length, 26)
  write(local)
  write(encoded)
  for (const piece of pieces) {
    entry.crc = crc32(piece, entry.crc)
    entry.size += piece.length
    write(piece)
  }
  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(0x08074b50, 0)
  descriptor.writeUInt32LE(entry.crc, 4)
  descriptor.writeUInt32LE(entry.size, 8)
  descriptor.writeUInt32LE(entry.size, 12)
  write(descriptor)
  entries.push(entry)
}

function writeDirectory() {
  const start = position
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const isFar = entry.offset >= U32
    const extra = Buffer.alloc(isFar ? 12 : 0)
    if (isFar) {
      extra.writeUInt16LE(1, 0)
      extra.writeUInt16LE(8, 2)
      extra.writeBigUInt64LE(BigInt(entry.offset), 4)
    }
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(isFar ? 45 : 20, 4)
    central.writeUInt16LE(isFar ? 45 : 20, 6)
    central.writeUInt16LE(DATA_DESCRIPTOR_FLAG, 8)
    central.writeUInt16LE(DOS_DATE_1980, 14)
    central.writeUInt32LE(entry.crc, 16)
    central.writeUInt32LE(entry.size, 20)
    central.writeUInt32LE(entry.size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(extra.length, 30)
    central.writeUInt32LE(isFar ? U32 : entry.offset, 42)
    write(central)
    write(name)
    write(extra)
  }
  const size = position - start
  const isZip64 = start >= U32
  if (isZip64) {
    const recordAt = position
    const record = Buffer.alloc(56)
    record.writeUInt32LE(0x06064b50, 0)
    record.writeBigUInt64LE(44n, 4)
    record.writeUInt16LE(45, 12)
    record.writeUInt16LE(45, 14)
    record.writeBigUInt64LE(BigInt(entries.length), 24)
    record.writeBigUInt64LE(BigInt(entries.length), 32)
    record.writeBigUInt64LE(BigInt(size), 40)
    record.writeBigUInt64LE(BigInt(start), 48)
    write(record)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeBigUInt64LE(BigInt(recordAt), 8)
    locator.writeUInt32LE(1, 16)
    write(locator)
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(isZip64 ? U32 : start, 16)
  write(end)
}

const document = await canvasEntries()
for (const name of ['canvas.fig', 'thumbnail.png', 'meta.json']) {
  addEntry(name, [document[name]])
}
for (const { folder, name, pieces } of [...images, ...videos]) {
  addEntry(`${folder}/${name}`, pieces())
}
writeDirectory()
closeSync(file)
console.log(JSON.stringify({ out, bytes: position, images: images.length, videos: videos.length, entries: entries.length, layers: images.length + videos.length }))
