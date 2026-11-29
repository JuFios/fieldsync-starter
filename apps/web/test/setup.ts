import '@testing-library/jest-dom';
import { disposeClients } from './support';

afterEach(() => disposeClients());
