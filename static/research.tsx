import * as fs from 'fs';
import * as path from 'path';

import * as bibtex from '@retorquere/bibtex-parser';

import {header} from './build';
import './util';

const names = (e: bibtex.Entry) => {
  const buf: string[] = [];
  const authors = e.fields.author!;
  for (let i = 0; i < authors.length; i++) {
    const author = authors[i];
    const initials = author.firstName!.split(' ').map(n => n.endsWith('.') ? n : `${n[0]}.`);
    const name = `${author.lastName}, ${initials.join(' ')}`;
    buf.push(name);
    if (authors.length - 1 === i) break;
    buf.push(i === authors.length - 2 ? ' and ' : ', ');
  }
  return buf.join('');
};

const TYPES: {[type: string]: (entry: bibtex.Entry) => string} = {
  'article': e => {
    const volume = e.fields.number
      ? `${e.fields.volume}(${e.fields.number})`
      : e.fields.volume;
    return (e.fields.pages
      ? `${e.fields.journal}, ${volume}:${e.fields.pages}.`
      : `${e.fields.journal}, ${volume}.`);
  },
  'inproceedings': e => e.fields.pages
    ? `${e.fields.booktitle}, pages ${e.fields.pages}.`
    : `${e.fields.booktitle}.`,
  'mastersthesis': e => `Master's thesis, ${e.fields.school}, ${e.fields.address}.`,
  'phdthesis': e => `PhD thesis, ${e.fields.school}, ${e.fields.address}.`,
  'misc': e => e.fields.archiveprefix
    ? `${e.fields.archiveprefix}:${e.fields.eprint} [${e.fields.primaryclass}].` : '',
};

const Entry = ({entry: e}: {entry: bibtex.Entry}) => {
  const [author, date] = e.key.split(':');
  const name = /[A-Z][a-z]+[A-Z]/.test(author) && !author.startsWith('Mc')
    ? author.replaceAll(/[A-Z]/g, m => ` ${m}`).trimStart()
    : author;
  const id = `${name} ${date}`;
  const urls = e.fields.url.split(',');

  return <div id={e.key}>
    <dt><a href={`#${e.key}`} className='subtle'>[{id}]</a></dt>
    <dd>
      <a href={urls[0]} className='subtle'>
        <em>{e.fields.title}</em>. {names(e)} ({e.fields.year}) {TYPES[e.type](e)}
      </a>
      {urls.length > 1 && <>
        {' '}
        <a href={urls[1]} className='subtle'><em>(Includes supplementary text).</em></a>
      </>}
    </dd>
  </div>;
};

export function page(dir: string) {
  const file = fs.readFileSync(path.join(dir, 'research.bib'), 'utf8');
  const bib = bibtex.parse(file, {sentenceCase: false});
  if (bib.errors.length) {
    console.error(bib.errors);
    throw new Error('Error parsing research.bib');
  }
  bib.entries.sort((a: bibtex.Entry, b: bibtex.Entry) => {
    const as = a.key.split(':');
    const bs = b.key.split(':');

    const date = parseInt(bs[1], 10) - parseInt(as[1], 10);
    if (date) return date;

    return as[0].localeCompare(bs[0]);
  });

  const description =
    'Curated bibliography of academic papers and literature on competitive Pokémon AI, ' +
    'Pokémon battling, and artificial intelligence.';

  return {
    path: '/research/',
    title: 'Research | pkmn.ai',
    description,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'pkmn.ai Research',
      url: 'https://pkmn.ai/research/',
      description,
      keywords: [
        'competitive Pokémon AI',
        'Pokémon battling AI',
        'Pokémon battle AI',
      ],
    },
    style: `
    main {
      max-width: min(105ch, calc(100% - 4vh));
      margin: 1rem auto;
      line-height: 1.15;
    }
    dl > div {
      display: flex;
      flex-wrap: wrap;
    }
    dt {
      display: block;
      width: 20%;
      padding-right: 2ch;
      font-weight: normal;
    }
    dd {
      width: 80%;
      margin-bottom: 1rem;
      margin-left: auto;
    }
    @media(width < 768px) {
      dt { display: none; }
      dd { width: 100%; }
    }`,
    header: header('Research'),
    content: <dl>{bib.entries.map(entry => <Entry entry={entry} />)}</dl>,
  };
}
