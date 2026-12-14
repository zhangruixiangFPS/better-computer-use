// DSH Web client: inline image display for screenshot tools.
window.__ModuleLoader__.load({
  id: 'dsh-computer-use',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'conversation';
    const TOOLS = ['global_screenshot', 'bridge_screenshot'];

    function collectImages(block) {
      const content = block && block.content;
      if (!Array.isArray(content)) return [];
      const refs = [];
      for (const part of content) {
        if (!part || part.type !== 'image' || !part.attachment) continue;
        const a = part.attachment;
        if (a.attachmentId) refs.push(a);
      }
      return refs;
    }

    function ScreenshotToolView(props) {
      const { block, renderSlot, loadImage, fallback } = props;
      const call = block && (block.kind ? block.call : block);
      const name = call && call.name;
      const refs = collectImages(block);
      if (!TOOLS.includes(name) || !refs.length) return fallback ? fallback() : null;
      return h('div', { 'data-dsh-shot-view': name, style: { margin: '6px 0 6px 4px' } },
        renderSlot && loadImage
          ? renderSlot('tool.call.images', {
              images: refs.map((attachment) => ({ attachment })),
              loadImage,
              align: 'start',
            })
          : null);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // diagnostic marker to prove apply ran
        try {
          const d = document.createElement('div');
          d.id = 'dsh-computer-use-client-applied';
          d.style.display = 'none';
          (document.head || document.body).appendChild(d);
        } catch {}
        for (const key of TOOLS) {
          ctx.slots.inject('tool.call.toolview', () =>
            ctx.slots.register(
              { name: 'tool.call.toolview', key, locale: NS,
                children: { 'tool.call.images': { kind: 'single', scope: 'session' } } },
              ScreenshotToolView
            )
          );
        }
      },
    };
  },
});
