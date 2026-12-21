import * as client from './client';

const bind = () => client.bindAllClientTablePagers();
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bind);
} else {
  bind();
}
