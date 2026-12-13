import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
    plugins: [react()],
    server: {
        port: 5173
    },
    build: {
        rollupOptions: {
            output: {
                // Libraries change rarely, so browsers keep them cached across app releases.
                manualChunks: {
                    react: ['react', 'react-dom'],
                    charts: ['lightweight-charts']
                }
            }
        }
    }
});
