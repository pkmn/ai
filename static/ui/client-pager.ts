import * as fmt from './format';

const bind = () => fmt.bindAllClientTablePagers();
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bind);
} else {
  bind();
}
