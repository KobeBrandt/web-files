// @vitest-environment node
import { JSDOM } from 'jsdom'
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js'
import { expect, it, vi } from 'vitest'
import { OfficeTooLargeError, readSheets } from '../office'
import { formatNumber } from '../numberFormats'
import { trimSheet } from '../sheetCells'
import { cpuTime } from './cpuTime'
import FakeSheetWorker from './fakeSheetWorker'

vi.mock('../sheet.worker?worker&inline', () => import('./fakeSheetWorker'))

const { DOMParser, XMLSerializer, Element } = new JSDOM('').window
Object.assign(globalThis, { DOMParser, XMLSerializer, Element })

const SCHEMAS = 'http://schemas.openxmlformats.org'
const MAIN = `${SCHEMAS}/spreadsheetml/2006/main`
const KINDS = `${SCHEMAS}/officeDocument/2006/relationships`

const FORMATS = ['h:mm', '[h]:mm', '00000', 'yyyy-mm-dd']

interface TestSheet {
  name: string
  rows?: string
  isChart?: boolean
  /** For old kinds of sheets, which have no cells either. */
  oldKind?: string
  state?: string
}

const relationships = (links: string[]) =>
  `<Relationships xmlns="${SCHEMAS}/package/2006/relationships">${links.join('')}</Relationships>`

async function makeWorkbook(...sheets: TestSheet[]): Promise<File> {
  const files: Record<string, string> = {
    '[Content_Types].xml': `<Types xmlns="${SCHEMAS}/package/2006/content-types"/>`,
    '_rels/.rels': relationships([`<Relationship Id="r1" Type="${KINDS}/officeDocument" Target="xl/workbook.xml"/>`]),
    'xl/workbook.xml':
      `<workbook xmlns="${MAIN}" xmlns:r="${KINDS}"><sheets>` +
      sheets.map(({ name, state = 'visible' }, index) => `<sheet name="${name}" state="${state}" sheetId="${index + 1}" r:id="s${index}"/>`).join('') +
      '</sheets></workbook>',
    'xl/styles.xml':
      `<styleSheet xmlns="${MAIN}"><numFmts>` +
      FORMATS.map((code, index) => `<numFmt numFmtId="${200 + index}" formatCode="${code.replaceAll('"', '&quot;')}"/>`).join('') +
      '</numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="9"/>' +
      FORMATS.map((_, index) => `<xf numFmtId="${200 + index}"/>`).join('') +
      '</cellXfs></styleSheet>',
    'xl/_rels/workbook.xml.rels': relationships([
      `<Relationship Id="styles" Type="${KINDS}/styles" Target="styles.xml"/>`,
      ...sheets.map(({ isChart, oldKind }, index) => {
        const kind = oldKind ?? (isChart ? 'chartsheet' : 'worksheet')
        return `<Relationship Id="s${index}" Type="${KINDS}/${kind}" Target="${kind}s/sheet${index}.xml"/>`
      }),
    ]),
  }
  for (const [index, { rows = '', isChart }] of sheets.entries()) {
    if (isChart) files[`xl/chartsheets/sheet${index}.xml`] = `<chartsheet xmlns="${MAIN}"/>`
    else files[`xl/worksheets/sheet${index}.xml`] = `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`
  }
  const writer = new ZipWriter(new BlobWriter())
  for (const [path, content] of Object.entries(files)) await writer.add(path, new TextReader(content))
  return new File([await writer.close()], 'book.xlsx')
}

const cell = (place: string, value: string | number) => `<c r="${place}"><v>${value}</v></c>`
const row = (number: number, ...cells: string[]) => `<row r="${number}">${cells.join('')}</row>`

it('shows a small sheet with formatting in the last row', async () => {
  const rows = row(1, cell('A1', 1)) + row(10, cell('C10', 2)) + row(1048576, '<c r="C1048576" s="1"/>')
  const [sheet] = await readSheets(await makeWorkbook({ name: 'Data', rows }), 'en')
  expect(sheet!.rows).toHaveLength(10)
  expect(sheet!.rows[0]).toEqual(['1', '', ''])
  expect(sheet!.rows[9]).toEqual(['', '', '2'])
  expect(sheet!.cut).toBe(false)
})

it('says when values below or next to the shown part are left out', async () => {
  const far = row(1, cell('A1', 1)) + row(1048576, cell('XFD1048576', 2))
  const wide = row(1, cell('A1', 1), cell('AX1', 50), cell('AY1', 51))
  const sheets = await readSheets(
    await makeWorkbook({ name: 'Far', rows: far }, { name: 'Wide', rows: wide }, { name: 'Small', rows: row(1, cell('A1', 1)) }),
    'en',
  )
  expect(sheets.map(({ name, rows, cut }) => [name, rows.length, rows[0]!.length, cut])).toEqual([
    ['Far', 1, 1, true],
    ['Wide', 1, 50, true],
    ['Small', 1, 1, false],
  ])
})

it('shows the first 500 rows of a sheet without places', async () => {
  const rows = '<row><c><v>1</v></c></row>'.repeat(501)
  const [sheet] = await readSheets(await makeWorkbook({ name: 'Data', rows }), 'en')
  expect(sheet!.rows).toHaveLength(500)
  expect(sheet!.cut).toBe(true)
})

it('shows the other sheets next to a chart sheet', async () => {
  const data = { name: 'Data', rows: row(1, cell('A1', 1)) }
  const chart = { name: 'Chart', isChart: true }
  const show = async (...sheets: TestSheet[]) =>
    (await readSheets(await makeWorkbook(...sheets), 'en')).map(({ name, rows, isChart }) => [name, rows.length, isChart])
  expect(await show(data, chart)).toEqual([['Data', 1, false], ['Chart', 0, true]])
  expect(await show(chart, data)).toEqual([['Chart', 0, true], ['Data', 1, false]])
  expect(await show(data, chart, data)).toEqual([['Data', 1, false], ['Chart', 0, true], ['Data', 1, false]])
  expect(await show(chart)).toEqual([['Chart', 0, true]])
})

it.each(['dialogsheet', 'xlMacrosheet'])('shows the other sheets next to a %s', async (oldKind) => {
  const data = { name: 'Data', rows: row(1, cell('A1', 1)) }
  const sheets = await readSheets(await makeWorkbook({ name: 'Old', oldKind }, data), 'en')
  expect(sheets.map(({ name, rows, isChart }) => [name, rows.length, isChart])).toEqual([['Old', 0, false], ['Data', 1, false]])
})

it('refuses a place that Excel never writes', async () => {
  const rows = row(1, cell('ZZZZ99999999', 1))
  await expect(readSheets(await makeWorkbook({ name: 'Data', rows }), 'en')).rejects.toBeInstanceOf(OfficeTooLargeError)
})

it('leaves empty cells with a format out without a word', () => {
  const xml = '<x:row r="501" x="a>b"><x:c r="A501" s="1"><x:v></x:v></x:c></x:row><x:row r="1"><x:c r="A1"/></x:row>'
  expect(trimSheet(xml)).toEqual({ xml: '<x:row r="1"><x:c r="A1"/></x:row>', cut: false })
})

it('shows numbers with the format of their cell, and error codes', async () => {
  const styled = (place: string, style: number, value: string) => `<c r="${place}" s="${style}"><v>${value}</v></c>`
  const rows =
    row(1, styled('A1', 2, '0.3958333333'), styled('B1', 3, '1.25'), styled('C1', 1, '0.25'), styled('D1', 4, '123')) +
    row(2, styled('A2', 5, '45000'), cell('B2', '1e-12'), '<c r="E2" t="e"><v>#N/A</v></c>') +
    row(4, '<c r="B4" t="e"><f>1/0</f><v>#DIV/0!</v></c>')
  const [sheet] = await readSheets(await makeWorkbook({ name: 'Data', rows }), 'en-GB')
  expect(sheet!.rows).toEqual([
    ['09:30', '30:00', '25%', '00123', ''],
    ['15 Mar 2023', '1E-12', '', '', '#N/A'],
    ['', '', '', '', ''],
    ['', '#DIV/0!', '', '', ''],
  ])
})

it('marks hidden sheets', async () => {
  const file = await makeWorkbook({ name: 'a' }, { name: 'b', state: 'hidden' }, { name: 'c', state: 'veryHidden' })
  expect((await readSheets(file, 'en')).map(({ isHidden }) => isHidden)).toEqual([false, true, true])
})

it.each([
  [1.0208333333, 'h:mm', '00:30'],
  [0.5, 'hh:mm:ss', '12:00:00'],
  [0.0086805556, 'mm:ss', '12:30'],
  [1.5, '[mm]:ss', '2160:00'],
  [-0.0416666667, '[h]:mm', '-1:00'],
  [1234.5, '"€" #,##0.00', '€ 1,234.50'],
  [-1234.5, '#,##0.00\\ [$€-813];[Red]-#,##0.00\\ [$€-813]', '-1,234.50 €'],
  [-5, '$0.00', '-$5.00'],
  [-0.001, '0.0', '0.0'],
  [0, '_-* #,##0.00_-;-* #,##0.00_-;_-* "-"??_-;_-@_-', '-'],
  [0, '0;-0;"none"', 'none'],
  [0, '#', null],
  [2.7, '0" days"', '3 days'],
  [0.12345, '0.0%', '12.3%'],
  [1500000, '0.0,,"M"', '1.5M'],
  [3, ';;;', null],
  [5, 'General', null],
  [5, '@', null],
  [0.5, '# ?/?', null],
  [5, '[>3]0.0;0', null],
  [45000, 'd mmm yyyy h:mm', null],
  [45000, 'mmm', null],
])('formats %d with %s', (value, format, expected) => {
  expect(formatNumber(value, format, 'en-GB')).toBe(expected)
})

it('reads a hostile number format quickly', () => {
  const formatAll = () => {
    for (const part of ['"', '\\', '[$', '[', '0,', ';', '_']) {
      formatNumber(1, part.repeat(20_000), 'en')
      formatNumber(1, part.repeat(255 / part.length), 'en')
    }
  }
  expect(cpuTime(formatAll)).toBeLessThan(1000)
})

it('stops the work when another file is opened', async () => {
  const file = await makeWorkbook({ name: 'Data', rows: row(1, cell('A1', 1)) })
  const stop = new AbortController()
  const ended = FakeSheetWorker.ended
  const post = vi.spyOn(FakeSheetWorker.prototype, 'postMessage').mockImplementation(async () => stop.abort())
  await expect(readSheets(file, 'en', 'a.xlsx', stop.signal)).rejects.toHaveProperty('name', 'AbortError')
  expect(post).toHaveBeenCalledOnce()
  expect(FakeSheetWorker.ended).toBe(ended + 1)
  post.mockRestore()
})
