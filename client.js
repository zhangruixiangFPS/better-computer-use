// DSH Web client: render screenshot images inline after the tool call message.
// Registers a toolview for our screenshot tools; falls back to the host card otherwise.
window.__ModuleLoader__.load({
  id: 'dsh-computer-use',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    function collectImages(block) {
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

    function ScreenshotToolView(props) {
      const { block, renderSlot, loadImage, toolName, fallback } = props;
      const name = toolName || (block && block.call && block.call.name) || '';
      const refs = collectImages(block);
      // Only handle our screenshot tools; everything else uses the host card.
      if ((name !== 'global_screenshot' && name !== 'bridge_screenshot') || !refs.length) {
        return fallback ? fallback() : null;
      }
      return h('div', { style: { margin: '6px 0 6px 4px' } },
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
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register(
            { name: 'tool.call.toolview', locale: 'conversation' },
            ScreenshotToolView
          )
        );
      },
    };
  },
});
