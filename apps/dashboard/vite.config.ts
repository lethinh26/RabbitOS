import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import {fileURLToPath} from 'node:url';
export default defineConfig({
 root:fileURLToPath(new URL('./',import.meta.url)),plugins:[react()],
 server:{host:'127.0.0.1',port:5173,strictPort:true,proxy:{'/api/v1':{target:process.env.RABBIT_API_PROXY??'http://127.0.0.1:3000',changeOrigin:false},'/__fixture':{target:process.env.RABBIT_API_PROXY??'http://127.0.0.1:3000',changeOrigin:false}}},
 build:{outDir:'dist',emptyOutDir:true,target:'es2022'}
});
