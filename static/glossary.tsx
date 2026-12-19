import * as fs from 'fs';
import * as path from 'path';

import * as site from 'site';
import * as yaml from 'yaml';

import {header} from './build';
import {raw, slugify} from './util';

export function page(dir: string) {
  const intro = site.html.render(fs.readFileSync(path.join(dir, 'glossary.dj'), 'utf8'));

  const glossary: {[term: string]: string} =
    yaml.parse(fs.readFileSync(path.join(dir, 'glossary.yml'), 'utf8'));

  const terms = Object.keys(glossary).sort((a, b) =>
    a.toLocaleLowerCase().localeCompare(b.toLocaleLowerCase()));

  const description =
    'Glossary of competitive Pokémon AI, Pokémon battling, and artificial intelligence ' +
    'terminology on pkmn.ai.';

  return {
    path: '/glossary/',
    title: 'Glossary | pkmn.ai',
    description,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'DefinedTermSet',
      name: 'pkmn.ai Glossary',
      url: 'https://pkmn.ai/glossary/',
      description,
      keywords: [
        'competitive Pokémon AI',
        'Pokémon battling AI',
        'Pokémon battle AI',
      ],
    },
    header: header('Glossary'),
    content: <>
      {raw(intro)}
      <dl>
        {terms.map(term => {
          const id = slugify(term);
          return <div id={id}>
            <dt><a href={`#${id}`} className='subtle'>{term}</a></dt>
            <dd>{raw(site.html.render(glossary[term]))}</dd>
          </div>;
        })}
      </dl>
    </>,
  };
}
