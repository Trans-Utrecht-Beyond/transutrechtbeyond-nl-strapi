type Link = { readonly Text: string; readonly Target: string };
type MenuItem = { readonly Label: string; readonly Target: string | null; readonly Children: readonly Link[] };

const link = (Label: string, Target: string): MenuItem => ({ Label, Target, Children: [] });
const submenu = (Label: string, Children: readonly Link[]): MenuItem => ({ Label, Target: null, Children });

export const menuSeed: Readonly<Record<string, readonly MenuItem[]>> = {
  nl: [
    link('Startpagina', '/'),
    link('Nieuws', '/nieuws'),
    submenu('Over ons', [
      { Text: 'Wie zijn we?', Target: '/over-ons' },
      { Text: 'Doneren', Target: '/doneren' },
      { Text: 'Ethische code', Target: '/ethische-code' },
      { Text: 'Democratie', Target: '/democracy' },
    ]),
    submenu('Voor deelnemers', [
      { Text: 'Juridische ondersteuning', Target: '/juridische-ondersteuning' },
      { Text: 'Werken bij', Target: '/jobs' },
      { Text: 'Gedragscode', Target: '/gedragscode' },
      { Text: 'Vertrouwenspersoon', Target: '/vertrouwenspersoon' },
      { Text: 'Lidmaatschap & vrijwilligers', Target: '/lid-of-vrijwilliger-worden' },
    ]),
    link('Evenementen', '/evenementen'),
  ],
  en: [
    link('Home', '/'),
    link('News', '/nieuws'),
    submenu('About us', [
      { Text: 'Who are we?', Target: '/over-ons' },
      { Text: 'Donate', Target: '/doneren' },
      { Text: 'Code of Ethics', Target: '/ethische-code' },
      { Text: 'Democracy', Target: '/democracy' },
    ]),
    submenu('For participants', [
      { Text: 'Legal support', Target: '/juridische-ondersteuning' },
      { Text: 'Open positions', Target: '/jobs' },
      { Text: 'Code of Conduct', Target: '/gedragscode' },
      { Text: 'Confidant', Target: '/vertrouwenspersoon' },
      { Text: 'Membership & Volunteers', Target: '/lid-of-vrijwilliger-worden' },
    ]),
    link('Events', '/evenementen'),
  ],
};
