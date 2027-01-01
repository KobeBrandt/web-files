// @vitest-environment node
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import { openArchive } from '../archives'
import type { FileEntry } from '../folders'
import { attachmentFolder, MailError, readField, readMail, showMail } from '../mail'
import { riskOf } from '../risk'
import { compoundFile, type Folder } from './compoundFile'

vi.mock('dompurify', async (original) => {
  const { default: create } = await original<typeof import('dompurify')>()
  return { default: create(new JSDOM('').window) }
})
Object.assign(globalThis, { DOMParser: new JSDOM('').window.DOMParser })

const base64 = (text: string | Uint8Array) => Buffer.from(text).toString('base64')
/** One character for each byte, as in a file that isn't UTF-8. */
const eml = (text: string) => new File([Buffer.from(text.replace(/\n/g, '\r\n'), 'latin1')], 'a.eml')
const read = (text: string) => readMail(eml(text))
const html = async (contents: string) =>
  (await showMail(await read(`Subject: a\nContent-Type: text/html\n\n${contents}`)))!

describe('an .eml', () => {
  it('shows the fields and the text with accents', async () => {
    const mail = await read(
      'From: =?utf-8?B?UmVuw6k=?= <rene@example.com>\nTo: a@example.com,\n b@example.com\nCc: =?iso-8859-1?Q?J=F6rg_B?= <c@example.com>\n' +
        // One letter is cut in half between the two words.
        'Subject: =?utf-8?Q?Caf=C3?= =?utf-8?Q?=A9?= bill\nDate: Thu, 24 Dec 2026 10:00:00 +0100 (CET)\n' +
        'Content-Type: text/plain; charset=iso-8859-1\nContent-Transfer-Encoding: quoted-printable\n\nTr=E8s =\nbien  \nend',
    )
    expect(mail).toMatchObject({
      from: 'René <rene@example.com>', to: 'a@example.com, b@example.com', cc: 'Jörg B <c@example.com>',
      subject: 'Café bill', date: new Date('2026-12-24T09:00:00Z'), html: null, text: 'Très bien\r\nend', attachments: [],
    })
  })

  it.each([
    ['a "=" at the very end', 'Total 1250=', 'Total 1250'],
    ['an empty line after the "="', 'Total 1250=\n', 'Total 1250'],
    ['a line end before a last "="', 'Total 1250\n=', 'Total 1250\r\n'],
    ['line ends of its own', 'Total 1250\n\n', 'Total 1250\r\n\r\n'],
    ['an encoded line end', 'Total 1250=0D=0A', 'Total 1250\r\n'],
    ['only a "="', '=', ''],
  ])('keeps the whole end of a text and an attachment with %s', async (_, encoded, expected) => {
    const part = (fields: string) => `--b\nContent-Type: text/plain${fields}\nContent-Transfer-Encoding: quoted-printable\n\n${encoded}\n`
    const { text, attachments } = await read(
      `Subject: a\nContent-Type: multipart/mixed; boundary=b\n\n${part('')}${part('; name=a.txt')}--b--`,
    )
    expect(text).toBe(expected)
    expect(await attachments[0]!.file.text()).toBe(expected)
  })

  it('takes the HTML when there are two forms, and keeps the attachments', async () => {
    const mail = await read(
      'Subject: a\nContent-Type: multipart/mixed; boundary="out er"\n\nignored\n--out er\nContent-Type: multipart/alternative; boundary=in\n\n' +
        '--in\n\nplain\n--in\nContent-Type: text/html; charset=utf-8\nContent-Transfer-Encoding: base64\n\n' + base64('<p>Héllo</p>') + '\n--in--\n' +
        "--out er\nContent-Type: application/pdf\nContent-Disposition: attachment; filename=old.pdf; filename*0*=utf-8''r%C3%A9; filename*1=sum.pdf\nContent-Transfer-Encoding: base64\n\n" + base64('%PDF') + '\n' +
        '--out er\nContent-Type: text/plain; name="../note.txt"\n\nnote\n--out er\nContent-Type: message/rfc822\n\nSubject: Inner\n\nhi\n--out er--\nend',
    )
    expect(mail.html).toBe('<p>Héllo</p>')
    expect(mail.attachments.map(({ file }) => file.name)).toEqual(['résum.pdf', '.._note.txt', 'Inner.eml'])
    expect(await mail.attachments[0]!.file.text()).toBe('%PDF')
    expect((await readMail(mail.attachments[2]!.file)).text).toBe('hi')
  })

  it('gives attachments their own names, and warns for a program', async () => {
    const part = '--b\nContent-Disposition: attachment; filename="invoice.pdf.exe"\n\nMZ\n'
    const file = eml(`Subject: a\nContent-Type: multipart/mixed; boundary=b\n\n${part}${part}--b\nContent-Type: application/x-a\n\nx\n--b--`)
    const { root, isZip } = await openArchive(file, 'a.eml')
    expect([await root.names(), isZip]).toEqual([['invoice.pdf.exe', 'invoice.pdf (2).exe', 'Attachment 3'], false])
    const [first] = (await root.list()) as FileEntry[]
    expect(await riskOf(first!)).toEqual({ level: 'danger', reason: 'doubleExtension' })
  })

  it('shows links as text with their real address', async () => {
    const { html: shown } = await html(
      '<a href="https://evil.example/x">https://bank.example</a> <a href="https://same.example">https://same.example</a> ' +
        '<a href="mailto:a@example.com">a@example.com</a> <a href="javascript:alert(1)">click</a>',
    )
    expect(shown).toBe('https://bank.example (https://evil.example/x) https://same.example a@example.com click')
  })

  it('removes everything that can run, load or send something', async () => {
    const shown = await html(
      '<script>x()</script><p onclick="x()" style="background:url(https://t.example)">Text</p><div style="display: none">hidden</div>' +
        '<form action="https://t.example"><input></form><iframe src="https://t.example"></iframe><img src="https://t.example/pixel.png" alt="Logo">',
    )
    expect(shown).toEqual({ html: '<p>Text</p>Logo', hasOutsidePictures: true })
  })

  it('shows the pictures that are in the message', async () => {
    const mail = await read(
      'Subject: a\nContent-Type: multipart/related; boundary=b\n\n--b\nContent-Type: text/html\n\n<img src="cid:p%40x" alt="Dot"><img src="cid:gone" alt="Gone">\n' +
        '--b\nContent-Type: image/gif\nContent-ID: <p@x>\nContent-Transfer-Encoding: base64\n\n' + base64('GIF89a') + '\n--b--',
    )
    expect((await showMail(mail))!.html).toBe(`<img src="data:image/gif;base64,${base64('GIF89a')}" alt="Dot">Gone`)
  })

  it('says when the message is encrypted', async () => {
    const mail = await read('Subject: a\nContent-Type: application/pkcs7-mime; name=smime.p7m\n\nabc')
    expect([mail.isSealed, mail.attachments[0]!.file.name]).toEqual([true, 'smime.p7m'])
  })

  it('refuses other files, and messages in messages without end', async () => {
    await expect(read('just some text')).rejects.toBeInstanceOf(MailError)
    const deep = Array.from({ length: 30 }, (_, index) => `Content-Type: multipart/mixed; boundary=b${index}x\n\n--b${index}x\n`).join('')
    await expect(read(`Subject: a\n${deep}`)).rejects.toBeInstanceOf(MailError)
  })

  it.each([
    ['attachment; filename="a \\"b\\"; c.txt"', 'a "b"; c.txt'],
    ["attachment; filename*=iso-8859-1''%E9.txt", 'é.txt'],
    ['attachment; filename*1=b.txt; filename*0=a', 'ab.txt'],
    ['attachment; filename="=?utf-8?B?w6kudHh0?="', 'é.txt'],
  ])('reads the name in %s', (field, name) => {
    expect(readField(field)).toMatchObject({ value: 'attachment', parameters: new Map([['filename', name]]) })
  })
})

describe('an Outlook .msg', () => {
  const wide = (text: string) => Buffer.from(text, 'utf16le')
  const number = (id: number, value: number | bigint) => {
    const bytes = Buffer.alloc(16)
    bytes.writeUInt16LE(3, 0)
    bytes.writeUInt16LE(id, 2)
    bytes.writeBigUInt64LE(BigInt(value), 8)
    return bytes
  }
  const properties = (header: number, ...numbers: Buffer[]) => Buffer.concat([Buffer.alloc(header), ...numbers])
  const SENT = (BigInt(Date.UTC(2026, 11, 24)) + 11_644_473_600_000n) * 10_000n
  const outlook = (folder: Folder) => new File([compoundFile(folder) as BlobPart], 'a.msg')
  const inner: Folder = {
    '__properties_version1.0': properties(24),
    '__substg1.0_0037001F': wide('Inner é'),
    '__substg1.0_1000001F': wide('Inner text'),
    '__attach_version1.0_#00000000': {
      '__properties_version1.0': properties(8), '__substg1.0_3707001F': wide('ü.txt'), '__substg1.0_37010102': Buffer.from('deep'),
    },
  }
  const message: Folder = {
    '__properties_version1.0': properties(32, number(0x0039, SENT), number(0x3fde, 65001), number(0x3ffd, 1251)),
    '__substg1.0_0037001E': Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
    '__substg1.0_0042001F': wide('Ann'),
    '__substg1.0_0065001F': wide('/O=EXAMPLE/CN=ANN@HOME'),
    '__substg1.0_5D02001F': wide('ann@example.com'),
    '__substg1.0_10130102': Buffer.from(`<p>Hé</p>${'<!-- long -->'.repeat(1000)}`),
    '__recip_version1.0_#00000000': {
      '__properties_version1.0': properties(8, number(0x0c15, 1)), '__substg1.0_3001001F': wide('Bob'), '__substg1.0_39FE001F': wide('bob@example.com'),
    },
    '__recip_version1.0_#00000001': {
      '__properties_version1.0': properties(8, number(0x0c15, 2)), '__substg1.0_3001001F': wide('Cy'), '__substg1.0_3003001F': wide('/O=EXAMPLE/CN=CY@HOME'),
    },
    '__attach_version1.0_#00000000': {
      '__properties_version1.0': properties(8), '__substg1.0_3704001F': wide('LONGNA~1.PDF'), '__substg1.0_3707001F': wide('Long name.pdf'),
      '__substg1.0_37010102': Buffer.alloc(6000, 'x'),
    },
    '__attach_version1.0_#00000001': { '__properties_version1.0': properties(8, number(0x3705, 5)), '__substg1.0_3701000D': inner },
  }

  it('shows the message and gives its attachments', async () => {
    const mail = await readMail(outlook(message))
    expect(mail).toMatchObject({
      subject: 'Привет', from: 'Ann <ann@example.com>', to: 'Bob <bob@example.com>', cc: 'Cy', date: new Date('2026-12-24T00:00:00Z'),
    })
    expect((await showMail(mail))!.html).toBe('<p>Hé</p>')
    const files = (await attachmentFolder(mail, 'a.msg').list()) as FileEntry[]
    expect(files.map(({ name, size }) => [name, name.endsWith('pdf') && size])).toEqual([['Long name.pdf', 6000], ['Inner é.eml', false]])
  })

  it('opens a message in a message, with its own attachments', async () => {
    const { attachments } = await readMail(outlook(message))
    const mail = await readMail(attachments[1]!.file)
    expect(mail).toMatchObject({ subject: 'Inner é', text: 'Inner text' })
    expect([mail.attachments[0]!.file.name, await mail.attachments[0]!.file.text()]).toEqual(['ü.txt', 'deep'])
  })

  it('reads text in another encoding when only the HTML names one', async () => {
    const mail = await readMail(outlook({ '__properties_version1.0': properties(32, number(0x3fde, 950)), '__substg1.0_1000001E': Buffer.from([0xa4, 0xa4]) }))
    expect(mail.text).toBe('中')
  })

  it('says when the text is only in a form that it can not read', async () => {
    const mail = await readMail(outlook({ '__properties_version1.0': properties(32), '__substg1.0_10090102': Buffer.from('rtf') }))
    expect(mail.hasOtherText).toBe(true)
  })

  it('stops at a damaged file, also when it points in a circle', async () => {
    const whole = Buffer.from(compoundFile(message))
    await expect(readMail(new File([whole.subarray(0, 700)], 'a.msg'))).rejects.toThrow()
    // The list with the order of the sectors is in the first one.
    whole.fill(0, 512, 1024)
    await expect(readMail(new File([whole], 'a.msg'))).rejects.toBeInstanceOf(MailError)
    await expect(readMail(new File(['text'], 'a.msg'))).rejects.toBeInstanceOf(MailError)
  })
})
