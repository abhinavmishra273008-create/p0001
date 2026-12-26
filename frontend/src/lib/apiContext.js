import { createContext, useContext } from 'react';
import { apiDelete, apiGet, apiPost, apiPut } from './api';

/** Where the Algo 1 and the Algo 2 tab send their requests: to the live app, or to the recording that is open. */
const LIVE_API = { apiGet, apiPost, apiPut, apiDelete };

const inRecording = (request) => (path, body) => request(`/api/recording/session${path}`, body);
export const RECORDING_API = {
    apiGet: inRecording(apiGet),
    apiPost: inRecording(apiPost),
    apiPut: inRecording(apiPut),
    apiDelete: inRecording(apiDelete)
};

const ApiContext = createContext(LIVE_API);
export const ApiProvider = ApiContext.Provider;
export const useApi = () => useContext(ApiContext);
