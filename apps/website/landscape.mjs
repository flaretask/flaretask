// A pixel-art sunset drawn at build time. The sky is deliberately quiet behind the type.
import { PNG } from "pngjs"
import fs from "node:fs"
const w = 640,
  h = 288,
  sunX = 464,
  sunY = 144
export function landscape(file) {
  const png = new PNG({ width: w, height: h })
  let seed = 113
  function rand() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const rgb = (c) => (typeof c === "string" ? c.match(/../g).map((x) => parseInt(x, 16)) : c)
  const cap = (x) => Math.max(0, Math.min(1, x))
  function mix(a, b, k) {
    b = rgb(b)
    return rgb(a).map((n, i) => n + (b[i] - n) * cap(k))
  }
  function ramp(points, val) {
    for (let i = 1; i < points.length; i++)
      if (val <= points[i][0])
        return mix(
          points[i - 1][1],
          points[i][1],
          (val - points[i - 1][0]) / (points[i][0] - points[i - 1][0]),
        )
    return rgb(points.at(-1)[1])
  }
  function px(x, y, c, a = 1) {
    x = Math.round(x)
    y = Math.round(y)
    if (x < 0 || x >= w || y < 0 || y >= h) return
    const i = (y * w + x) * 4
    const d = png.data
    c = rgb(c)
    for (let k = 0; k < 3; k++) d[i + k] = Math.round(d[i + k] * (1 - a) + c[k] * a)
    d[i + 3] = 255
  }
  function rect(x, y, l, t, c, a = 1) {
    for (let i = 0; i < l; i++) for (let j = 0; j < t; j++) px(x + i, y + j, c, a)
  }
  function line(x, y, X, Y, c, a = 1) {
    const n = Math.max(1, Math.abs(x - X), Math.abs(y - Y))
    for (let i = 0; i <= n; i++) px(x + ((X - x) * i) / n, y + ((Y - y) * i) / n, c, a)
  }
  const field = Array.from({ length: 2000 }, rand)
  function noise(x, s) {
    x = x / s + 325
    const i = Math.floor(x),
      f = x - i
    return field[i % 2000] * (1 - f) + field[(i + 1) % 2000] * f - 0.5
  }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - sunX, y - sunY),
        sky = y + rand() * 1.3
      const color = ramp(
        [
          [0, "0b0c19"],
          [28, "14142e"],
          [75, "31275f"],
          [105, "62408a"],
          [127, "a85590"],
          [145, "e97987"],
          [167, "ff9866"],
          [188, "ffc27c"],
        ],
        sky,
      )
      const a = cap((x - 130) / 270) * cap((765 - x) / 155)
      let c = mix(
        ramp(
          [
            [0, "0b0c17"],
            [91, "101125"],
            [173, "191837"],
            [226, "52416a"],
          ],
          sky,
        ),
        color,
        a,
      )
      c = mix(c, "ff7742", Math.exp((-d * d) / 10000) * 0.67)
      c = mix(c, "ffbf60", Math.exp((-d * d) / 3000) * 0.75)
      if (d < 44) c = mix("fff8cd", "ffb349", (y - 110) / 64)
      px(x, y, c)
    }
  for (let i = 0; i < 300; i++) {
    const x = rand() * w,
      y = rand() * 147
    if (Math.hypot(x - sunX, y - sunY) < 62) continue
    const b = (rand() * 0.78 + 0.1) * (x < 300 ? 0.43 : 1)
    px(x, y, "ffe9e0", b)
    if (i % 18 === 0 && x > 275) {
      line(x - 1, y, x + 1, y, "ffecdf", b * 0.7)
      line(x, y - 2, x, y + 2, "ffecdf", b * 0.65)
      px(x, y, "ffffff")
    }
  }
  for (const [x, y, n] of [
    [371, 61, 24],
    [585, 36, 17],
    [306, 108, 12],
  ]) {
    for (let i = 0; i < n; i++) px(x + i, y - i * 0.48, "ffd9af", 1 - i / n)
    rect(x, y, 2, 1, "fffbe2")
  }
  // Strata of broken clouds with bright rims facing the horizon.
  function cloud(x, y, L, H, dark, light, alpha = 1) {
    for (let j = 0; j < L; j++) {
      const t = j / L,
        u = x + j
      const size =
        H *
        Math.sin(t * Math.PI) ** 0.7 *
        (0.75 + noise(u + 3, 14) * 1.25 + noise(u, 5) * 0.45 + noise(u, 2) * 0.25)
      const top = Math.floor(y - size + noise(u, 34) * 5)
      const bot = Math.ceil(y + noise(u, 21) * 4 + noise(u + 2, 9) * 2)
      for (let k = top; k < bot; k++) {
        let r = (k - top) / (bot - top)
        const b = r > 0.8 + noise(u, 17) * 0.2 ? 0.9 : r > 0.4 + noise(u, 4) * 0.25 ? 0.45 : 0.05
        px(u, k, mix(dark, light, b), alpha * cap(Math.sin(Math.PI * t) * 2.5))
      }
      if (rand() < 0.07) rect(u - 9, bot + rand() * 6 - 2, rand() * 17 + 1, 1, light, alpha * 0.5)
    }
  }
  cloud(540, 78, 174, 39, "30265d", "92518a", 0.9)
  cloud(248, 124, 125, 27, "29234f", "97507c", 0.88)
  cloud(308, 135, 109, 13, "663572", "f9787a", 0.91)
  cloud(560, 117, 128, 37, "542d69", "ed7476")
  cloud(482, 128, 100, 7, "ff9662", "ffad64", 0.84)
  cloud(346, 151, 105, 7, "b75679", "ff926a")
  cloud(403, 155, 71, 3, "ffb357", "ffb66a")
  cloud(468, 163, 110, 6, "ff9360", "ff9e68")
  for (let i = 0; i < 52; i++) {
    const x = 268 + rand() * 375,
      y = 94 + rand() * 78
    if (Math.hypot(x - sunX, y - sunY) > 43) rect(x, y, rand() * 24, 1, "ff9684", rand() * 0.29)
  }
  function profile(vertices, x) {
    let i = 1
    while (i < vertices.length - 1 && vertices[i][0] < x) i++
    const [x0, y0] = vertices[i - 1],
      [x1, y1] = vertices[i]
    return y0 + (y1 - y0) * cap((x - x0) / (x1 - x0))
  }
  function ridge(v, scale, tone, shine, base, index) {
    const edge = []
    for (let x = 0; x < w; x++) {
      const u = x + index * 117
      edge[x] = Math.round(
        profile(v, x) + scale * (noise(u, 19) * 10 + noise(u, 7) * 6 + noise(u, 3) * 3 + rand() * 1.4),
      )
    }
    for (let x = 0; x < w; x++) {
      const facing = Math.sign(sunX - x)
      for (let y = edge[x]; y <= base; y++) {
        const depth = y - edge[x]
        const shadow = (edge[x + facing * (3 + Math.floor(depth * 0.33))] ?? edge[x]) - edge[x]
        const b = shadow - depth * 0.49 + noise(x + y * 0.6, 4) * 4 + noise(x, 2) * 1.4
        const col = mix(tone, shine, b > 2.9 ? 0.83 : b > 0.5 ? 0.42 : depth < 2 ? 0.23 : 0)
        px(x, y, col)
      }
    }
    return edge
  }
  ridge(
    [
      [0, 200],
      [202, 172],
      [276, 151],
      [318, 163],
      [345, 144],
      [355, 151],
      [369, 146],
      [406, 170],
      [431, 164],
      [466, 180],
      [492, 171],
      [536, 141],
      [562, 150],
      [602, 126],
      [640, 132],
    ],
    1,
    "9e527f",
    "ffad85",
    196,
    2,
  )
  ridge(
    [
      [0, 159],
      [210, 191],
      [270, 184],
      [324, 161],
      [348, 171],
      [382, 153],
      [422, 181],
      [455, 186],
      [496, 179],
      [527, 159],
      [562, 174],
      [599, 147],
      [640, 139],
    ],
    1,
    "64417e",
    "dd7795",
    197,
    5,
  )
  ridge(
    [
      [0, 146],
      [132, 175],
      [220, 197],
      [303, 163],
      [346, 183],
      [369, 181],
      [392, 174],
      [436, 193],
      [483, 195],
      [516, 183],
      [570, 171],
      [620, 146],
      [640, 153],
    ],
    0.75,
    "43316b",
    "a46292",
    198,
    6,
  )
  for (let y = 196; y < 277; y++) {
    const k = (y - 196) / 81
    for (let x = 0; x < w; x++) {
      const wave = noise(x * 0.9 + y * 45, 6) * 19 + rand() * 3
      const dx = Math.abs(x - sunX)
      let c = mix("9a5988", "201f42", k * 1.2)
      c = mix(c, "ff8e71", cap(1 - dx / 66) * (1 - k * 0.9))
      if (dx < 12 + wave + 13 * k && rand() > 0.08) c = mix("ffdb80", "f27b60", k)
      px(x, y, c)
    }
    for (let j = 0; j < 18; j++)
      rect(rand() * w, y, rand() * 17, 1, rand() < 0.6 ? "362953" : "f0a1a0", rand() * 0.45)
  }
  function pine(x, y, n, color, edge) {
    n = Math.ceil(n)
    line(x, y, x, y - n, color)
    for (let j = 2; j < n * 0.91; j++) {
      let wing = (1 - ((j % Math.max(3, Math.floor(n * 0.12))) / n) * 4.5) * j * 0.246
      for (const dx of [-1, 1]) {
        const len = Math.max(1, Math.floor(wing * (0.45 + rand() * 0.9)))
        line(x, y - n + j, x + dx * len, y - n + j + len * 0.39, color)
        if (edge && dx < 0 && rand() < 0.35) px(x + dx * len, y - n + j + len * 0.39, edge, 0.48)
      }
    }
  }
  function pines(v, c, light, base, index, scale) {
    const edge = ridge(v, 0.45, c, light, base, index)
    for (let x = 0; x < w; x++)
      if (edge[x] < base && rand() < 0.64) pine(x, edge[x] + 1, 2 + rand() * scale, c)
    return edge
  }
  pines(
    [
      [0, 170],
      [199, 188],
      [283, 176],
      [314, 181],
      [375, 198],
      [423, 202],
      [451, 216],
      [501, 205],
      [562, 184],
      [640, 167],
    ],
    "332659",
    "774371",
    202,
    7,
    6,
  )
  pines(
    [
      [0, 141],
      [73, 167],
      [181, 189],
      [241, 208],
      [313, 191],
      [394, 215],
      [440, 224],
      [491, 222],
      [523, 205],
      [603, 181],
      [640, 166],
    ],
    "251e45",
    "573367",
    215,
    8,
    11,
  )
  // Darken the left skyline at night.
  for (let x = 0; x < 373; x++)
    for (let y = 0; y < 253; y++) px(x, y, "0b0c19", cap((380 - x) / 235) * (0.55 + 0.3 * cap(y / 180)))
  const cliff = pines(
    [
      [0, 187],
      [64, 199],
      [184, 227],
      [228, 210],
      [277, 213],
      [336, 231],
      [370, 239],
      [418, 274],
      [470, 244],
      [499, 225],
      [520, 208],
      [534, 198],
      [551, 197],
      [585, 202],
      [640, 185],
    ],
    "13142d",
    "3d2851",
    287,
    10,
    9,
  )
  for (const [x, n] of [
    [10, 54],
    [25, 32],
    [44, 22],
    [314, 21],
    [337, 16],
    [511, 26],
    [524, 17],
    [578, 41],
    [589, 33],
    [603, 54],
    [632, 67],
  ])
    pine(x, cliff[x] + 4, n, "12132a", "c95660")
  // Fire lookout with cross braces, balcony, illuminated cabin and aerial.
  const ink = "15122b",
    warm = "f07a4f"
  for (const x of [537, 552]) {
    line(x, 160, x + (x === 537 ? -4 : 4), 201, ink)
    line(x + 1, 160, x + 1 + (x === 537 ? -4 : 4), 201, ink)
  }
  for (let j = 0; j < 3; j++) {
    let y = 163 + j * 12
    line(537 - j, y, 553 + j, y, ink)
    line(537 - j, y, 553 + j, y + 12, ink)
    line(553 + j, y, 537 - j, y + 12, ink)
  }
  line(526, 198, 557, 164, ink)
  line(524, 197, 557, 161, ink)
  rect(527, 161, 36, 3, ink)
  rect(532, 145, 25, 16, ink)
  for (let i = 0; i < 8; i++) rect(528 + i * 2, 145 - i, 34 - 4 * i, 1, ink)
  line(528, 145, 542, 138, warm)
  rect(534, 148, 13, 7, "ff994e")
  rect(548, 148, 7, 7, "a14550")
  for (let x = 536; x < 555; x += 5) rect(x, 147, 1, 10, ink)
  line(528, 157, 562, 157, ink)
  for (let x = 528; x < 564; x += 4) line(x, 157, x, 161, ink)
  line(551, 144, 551, 117, ink)
  line(548, 128, 554, 128, ink)
  line(550, 135, 546, 142, ink)
  rect(550, 116, 2, 2, "ff5034")
  px(551, 116, "fff79e")
  for (let i = 0; i < 5; i++) {
    const x = 397 + i * 8,
      y = 120 + rand() * 13
    line(x - 2, y - 1, x, y + 1, "50234c")
    line(x, y + 1, x + 2, y, "50234c")
  }
  for (let x = 0; x < w; x++) {
    const y =
      profile(
        [
          [0, 221],
          [87, 245],
          [172, 224],
          [239, 240],
          [336, 262],
          [430, 276],
          [505, 248],
          [573, 232],
          [640, 207],
        ],
        x,
      ) +
      noise(x, 11) * 9
    rect(x, y, 1, h - y, "0a0c17")
    if (rand() < 0.22) pine(x, y + 1, rand() * (x > 558 || x < 110 ? 50 : 30) + 8, "0a0c17")
  }
  for (let y = 240; y < h; y++) rect(0, y, w, 1, "0a0c17", cap((y - 240) / 39))
  fs.writeFileSync(file, PNG.sync.write(png))
}
