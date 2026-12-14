// DSH Web client plugin: render image blocks returned by our screenshot tools
// inline in the conversation (GenericToolCard otherwise ignores image blocks).
window.__ModuleLoader__.load({
  id: 'dsh-computer-use',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    function imageRefs(block) {
      const content = block && block.content;
      if (!Array.isArray(content)) return [];
      const refs = [];
      for (const part of content) {
        if (!part || part.type !== 'image' || !part.attachment) continue;
        const a = part.attachment;
        if (typeof a.attachmentId !== 'string' || !a.attachmentId) continue;
        refs.push(a);
      }
      return refs;
    }

    function ScreenshotView(props) {
      const { block, renderSlot, loadImage, useDisclosure, t } = props;
      const refs = imageRefs(block);
      const { expanded, toggle } = (useDisclosure ? useDisclosure() : { expanded: true, toggle: () => {} });
      if (!refs.length) return null;
      return h('div', { style: { margin: '4px 0 4px 4px' } },
        renderSlot && loadImage
          ? renderSlot('tool.call.images', { images: refs.map((attachment) => ({ attachment })), loadImage, align: 'start' })
          : null,
        h('div', { style: { fontSize: '11px', opacity: 0.65, marginTop: '4px' } },
          refs.map((a, i) => h('div', { key: a.attachmentId + ':' + i },
            (a.width || '?') + 'x' + (a.height || '?') + ' · ' + (a.bytes || 0) + ' B')))
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const names = ['global_screenshot', 'bridge_screenshot'];
        ctx.slots.inject('tool.call.toolview', function* () {
          for (const key of names) {
            yield ctx.slots.register({
              name: 'tool.call.toolview',
              key,
              children: { 'tool.call.images': { kind: 'single', scope: 'session' } },
            }, ScreenshotView);
          }
        });
      },
    };
  },
});
