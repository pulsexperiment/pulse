/** The tabs following the scroll, the sliding pills under the tabs and chart ranges, scroll reveals, and the settle on changing totals. */
import { reducedMotion } from './dom';

/** Each group staggers by its position among its siblings. */
const REVEALS = ['.stage', '.kpis > .kpi', 'main > section.card', '.how > .tile', '.rules ol > li'];

export function initMotion(): void {
  const tabs = document.getElementById('tabs');
  if (tabs) {
    followSections(tabs);
    slidingPill(tabs, 'a', 'on');
  }
  const ranges = document.getElementById('ranges');
  if (ranges) slidingPill(ranges, 'button', 'is-on');

  if (reducedMotion()) return;
  document.documentElement.classList.add('motion');
  revealOnScroll();
  settleOnChange(document.querySelectorAll<HTMLElement>('.kpi b'));
  const art = document.getElementById('hero-art');
  const hero = document.getElementById('live');
  if (art && hero) leanToward(hero, art);
}

/** The hero mark tilts a few degrees toward the pointer while it is over the hero. */
function leanToward(area: HTMLElement, target: HTMLElement): void {
  if (!window.matchMedia('(hover: hover)').matches) return;
  let frame = 0;
  area.addEventListener('pointermove', (event) => {
    const box = target.getBoundingClientRect();
    const x = Math.max(-1, Math.min(1, (event.clientX - (box.left + box.width / 2)) / (box.width / 2)));
    const y = Math.max(-1, Math.min(1, (event.clientY - (box.top + box.height / 2)) / (box.height / 2)));
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      target.style.transform = `perspective(900px) rotateX(${(-y * 7).toFixed(2)}deg) rotateY(${(x * 9).toFixed(2)}deg)`;
    });
  });
  area.addEventListener('pointerleave', () => {
    cancelAnimationFrame(frame);
    target.style.transform = '';
  });
}

/** Marks the tab of the section being read. */
function followSections(tabs: HTMLElement): void {
  const links = Array.from(tabs.querySelectorAll<HTMLAnchorElement>('a[href^="#"]'));
  const sections = links
    .map((link) => document.getElementById(link.getAttribute('href')!.slice(1)))
    .filter((section): section is HTMLElement => section !== null);
  const update = (): void => {
    let current = sections[0]?.id ?? '';
    for (const section of sections) if (section.getBoundingClientRect().top < 140) current = section.id;
    links.forEach((link) => link.classList.toggle('on', link.getAttribute('href') === `#${current}`));
  };
  window.addEventListener('scroll', update, { passive: true });
  update();
}

function revealOnScroll(): void {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-shown');
        observer.unobserve(entry.target);
      }
    },
    { threshold: 0.12, rootMargin: '0px 0px -6% 0px' },
  );
  for (const selector of REVEALS) {
    document.querySelectorAll<HTMLElement>(selector).forEach((node) => {
      const index = node.parentElement ? Array.prototype.indexOf.call(node.parentElement.children, node) : 0;
      // Sections stagger only against neighbours that arrive together, not by page position.
      node.dataset.reveal = '';
      node.style.setProperty('--i', String(selector.startsWith('main') ? 0 : Math.min(index, 6)));
      observer.observe(node);
    });
  }
}

/** One pill behind a row of links or buttons, sliding to whichever item is active. */
function slidingPill(group: HTMLElement, items: string, activeClass: string): void {
  const pill = document.createElement('i');
  pill.className = 'slide-pill';
  pill.setAttribute('aria-hidden', 'true');
  group.prepend(pill);

  let shown = false;
  const place = (): void => {
    const target = group.querySelector<HTMLElement>(`${items}.${activeClass}`);
    if (!target || !target.offsetWidth) {
      pill.style.opacity = '0';
      shown = false;
      return;
    }
    // Appearing from nothing jumps into place; only moves between items slide.
    if (!shown) pill.classList.add('is-jump');
    pill.style.width = `${target.offsetWidth}px`;
    pill.style.height = `${target.offsetHeight}px`;
    pill.style.transform = `translate(${target.offsetLeft}px, ${target.offsetTop}px)`;
    pill.style.opacity = '1';
    if (!shown) {
      void pill.offsetWidth;
      pill.classList.remove('is-jump');
    }
    shown = true;
  };

  new MutationObserver(place).observe(group, { subtree: true, attributes: true, attributeFilter: ['class'] });
  window.addEventListener('resize', place);
  void document.fonts.ready.then(place);
  place();
}

/** Replays a short settle whenever a total's text actually changes. */
function settleOnChange(nodes: NodeListOf<HTMLElement>): void {
  const observer = new MutationObserver((records) => {
    const touched = new Set<HTMLElement>();
    for (const record of records) {
      const target = record.target instanceof HTMLElement ? record.target : record.target.parentElement;
      const host = target?.closest<HTMLElement>('.kpi b');
      if (host) touched.add(host);
    }
    touched.forEach((node) => {
      node.animate(
        [
          { opacity: 0.32, transform: 'translateY(7px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 520, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    });
  });
  nodes.forEach((node) => observer.observe(node, { childList: true, characterData: true, subtree: true }));
}
