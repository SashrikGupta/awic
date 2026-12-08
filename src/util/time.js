import { TZ } from '../config.js'

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
const hmFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

/** 'YYYY-MM-DD' in Asia/Kolkata */
export const dayKey = (ms = Date.now()) => dayFmt.format(ms)

/** 'HH:mm' in Asia/Kolkata, from unix seconds */
export const hhmm = (sec) => hmFmt.format(sec * 1000)

export const nowSec = () => Math.floor(Date.now() / 1000)

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** WhatsApp timestamps can be number or protobuf Long */
export const toNum = (v) => (v == null ? 0 : typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v))
