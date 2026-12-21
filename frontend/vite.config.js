import {defineConfig} from 'vite'

const proxy = {'/api':'http://127.0.0.1:5055','/layers':'http://127.0.0.1:5055'}
export default defineConfig({server:{proxy},preview:{proxy}})
