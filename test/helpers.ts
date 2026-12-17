const crypto = require('crypto')
const { hashText } = require('../src/utils')
const { APP_DATA_SECRET, DOMAIN_SERVER_SECRET } = require('../src/constants')

function encryptEcb(text, key) {
  const cipher = crypto.createCipheriv('aes-256-ecb', Buffer.from(key, 'utf8'), null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64')
}

function encryptApiPayload(value, timestamp) {
  const key = hashText(`${timestamp}${APP_DATA_SECRET}`)
  return JSON.stringify({ code: 200, data: encryptEcb(JSON.stringify(value), key) })
}

function encryptServerList(servers) {
  const key = hashText(DOMAIN_SERVER_SECRET)
  return encryptEcb(JSON.stringify({ Server: servers }), key)
}

function makeImage(width, height, pixel = (x, y) => [x % 256, y % 256, 128, 255]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      const value = pixel(x, y)
      data.set(value, offset)
    }
  }
  return { data, width, height }
}

module.exports = { encryptEcb, encryptApiPayload, encryptServerList, makeImage }
