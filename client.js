// DSH Web client plugin: render image blocks from screenshot tools inline.
window.__ModuleLoader__.load({
  id: 'dsh-computer-use',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'conversation';

    function imageRefs(block) {
      const content = block && block.content;
      if (!Array.isArray(content)) return [];
      const refs = [];
      for (const part of content) {
        if (!part || part.type !== 'image' || !part.attachment) continue;
        const a = part.attachment;
        if (typeof a.attachmentId === 'string' && a.attachmentId) refs.push(a);
      }
      return refs;
    }

    function ScreenshotView(props) {
      const { block, renderSlot, loadImage, useDisclosure } = props;
      const refs = imageRefs(block);
      const disclosure = useDisclosure ? useDisclosure() : { expanded: true };
      if (!refs.length) return null;
      const meta = h('div', { style: { fontSize: '11px', opacity: 0.7, marginTop: '4px' } },
        refs.map((a, i) => h('div', { key: a.attachmentId + ':' + i },
          (a.width || '?') + 'x' + (a.height || '?') + ' · ' + (a.bytes || 0) + ' B')));
      return h('div', { style: { margin: '4px 0 4px 4px' } },
        renderSlot && loadImage
          ? renderSlot('tool.call.images', { images: refs.map((attachment) => ({ attachment })), loadImage, align: 'start' })
          : null,
        meta);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('tool.call.toolview', function* () {
          for (const key of ['global_screenshot', 'bridge_screenshot']) {
            yield ctx.slots.register({
              name: 'tool.call.toolview',
              key,
              locale: NS,
              children: { 'tool.call.images': { kind: 'single', scope: 'session' } },
            }, ScreenshotView);
          }
        });
      },
    };
  },
});
